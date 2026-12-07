--------------------------- MODULE BatchProcessing ---------------------------
(*
 * Models: src/index.ts, src/scheduler.ts, src/storage.ts
 *
 * Formal model of HypeDelta's content ingestion -> claim extraction -> embedding
 * -> PostgreSQL transaction commit protocol across multiple cycles & arrivals.
 *
 * Scope Boundary (Single-Process Locking + Cross-Container Advisory Locks):
 * - `lockHolder` models single-process mutual exclusion enforced in-memory by
 *   `OperationCoordinator` within one worker/scheduler Node.js process.
 * - Cross-process / cross-container mutual exclusion between the worker scheduler
 *   and web-triggered CLI `process`/`synthesize` runs is enforced separately via
 *   PostgreSQL session advisory locks (`withAdvisoryLock` in `src/storage.ts`).
 *
 * Compares:
 * - Fixed  (UseAtomicSingleFlight = TRUE):  Scheduler acquires single-flight `process`
 *                                           lock, selects only `processed = FALSE` rows,
 *                                           persists claims WITH embeddings AND marks ALL
 *                                           batch rows (relevant + noise) processed in one
 *                                           atomic transaction (with rollback on failure).
 * - Buggy  (UseAtomicSingleFlight = FALSE): Pre-hardening behavior where overlapping
 *                                           scheduler ticks read unprocessed items
 *                                           concurrently, `storeResults` drops embeddings,
 *                                           and noise items are marked processed in a
 *                                           separate post-commit step vulnerable to crash.
 *)

EXTENDS Integers, FiniteSets

CONSTANTS
  Workers,                \* {"w1", "w2"}
  Items,                  \* {"rel1", "rel2", "noise1"}
  RelevantItems,          \* {"rel1", "rel2"}
  UseAtomicSingleFlight   \* TRUE for fixed, FALSE for buggy

VARIABLES
  arrived,                \* [Items -> BOOLEAN] (ingested into DB content table)
  processed,              \* [Items -> BOOLEAN] (DB content.processed_at IS NOT NULL)
  claimsCount,            \* [Items -> 0..2]    (DB extracted_claims rows per item)
  embeddingStored,        \* [Items -> BOOLEAN] (DB content_embeddings persisted)
  lockHolder,             \* Workers \cup {"none"}
  workerPhase,            \* [Workers -> {"idle", "fetched", "postCommit", "crashed"}]
  workerBatch             \* [Workers -> SUBSET Items]

vars == <<arrived, processed, claimsCount, embeddingStored, lockHolder, workerPhase, workerBatch>>

TypeOK ==
  /\ arrived \in [Items -> BOOLEAN]
  /\ processed \in [Items -> BOOLEAN]
  /\ claimsCount \in [Items -> 0..2]
  /\ embeddingStored \in [Items -> BOOLEAN]
  /\ lockHolder \in Workers \cup {"none"}
  /\ workerPhase \in [Workers -> {"idle", "fetched", "postCommit", "crashed"}]
  /\ workerBatch \in [Workers -> SUBSET Items]

Init ==
  /\ arrived = [i \in Items |-> FALSE]
  /\ processed = [i \in Items |-> FALSE]
  /\ claimsCount = [i \in Items |-> 0]
  /\ embeddingStored = [i \in Items |-> FALSE]
  /\ lockHolder = "none"
  /\ workerPhase = [w \in Workers |-> "idle"]
  /\ workerBatch = [w \in Workers |-> {}]

(* Fetcher ingests a new raw content row into the DB *)
IngestItem(i) ==
  /\ ~arrived[i]
  /\ arrived' = [arrived EXCEPT ![i] = TRUE]
  /\ UNCHANGED <<processed, claimsCount, embeddingStored, lockHolder, workerPhase, workerBatch>>

(* Worker starts a processing cycle and reads pending unprocessed content from DB *)
StartBatch(w) ==
  /\ workerPhase[w] = "idle"
  /\ LET unprocessed == { i \in Items : arrived[i] /\ ~processed[i] } IN
     /\ unprocessed # {}
     /\ IF UseAtomicSingleFlight THEN
          /\ lockHolder = "none"
          /\ lockHolder' = w
          /\ workerBatch' = [workerBatch EXCEPT ![w] = unprocessed]
        ELSE
          \* Buggy: no single-flight lock; overlapping ticks read the same rows
          /\ lockHolder' = lockHolder
          /\ workerBatch' = [workerBatch EXCEPT ![w] = unprocessed]
     /\ workerPhase' = [workerPhase EXCEPT ![w] = "fetched"]
     /\ UNCHANGED <<arrived, processed, claimsCount, embeddingStored>>

(* Commit DB transaction *)
CommitTx(w) ==
  /\ workerPhase[w] = "fetched"
  /\ LET batch == workerBatch[w]
         rel == batch \cap RelevantItems IN
     IF UseAtomicSingleFlight THEN
       \* Fixed: claims + embeddings + ALL batch processed marks commit atomically!
       /\ claimsCount' = [i \in Items |-> IF i \in rel /\ claimsCount[i] < 2 THEN claimsCount[i] + 1 ELSE claimsCount[i]]
       /\ embeddingStored' = [i \in Items |-> IF i \in rel THEN TRUE ELSE embeddingStored[i]]
       /\ processed' = [i \in Items |-> IF i \in batch THEN TRUE ELSE processed[i]]
       /\ workerPhase' = [workerPhase EXCEPT ![w] = "idle"]
       /\ lockHolder' = IF lockHolder = w THEN "none" ELSE lockHolder
       /\ workerBatch' = [workerBatch EXCEPT ![w] = {}]
       /\ UNCHANGED arrived
     ELSE
       \* Buggy: claims written WITHOUT embeddings; only relevant items marked inside tx!
       /\ claimsCount' = [i \in Items |-> IF i \in rel /\ claimsCount[i] < 2 THEN claimsCount[i] + 1 ELSE claimsCount[i]]
       /\ embeddingStored' = embeddingStored
       /\ processed' = [i \in Items |-> IF i \in rel THEN TRUE ELSE processed[i]]
       /\ workerPhase' = [workerPhase EXCEPT ![w] = "postCommit"]
       /\ UNCHANGED <<arrived, lockHolder, workerBatch>>

(* Rollback DB transaction on transient DB error (preserves clean state & releases lock) *)
RollbackTx(w) ==
  /\ workerPhase[w] = "fetched"
  /\ workerPhase' = [workerPhase EXCEPT ![w] = "idle"]
  /\ lockHolder' = IF lockHolder = w THEN "none" ELSE lockHolder
  /\ workerBatch' = [workerBatch EXCEPT ![w] = {}]
  /\ UNCHANGED <<arrived, processed, claimsCount, embeddingStored>>

(* Buggy-only: post-commit markProcessed for noise items succeeds *)
PostCommitMarkAll(w) ==
  /\ ~UseAtomicSingleFlight
  /\ workerPhase[w] = "postCommit"
  /\ processed' = [i \in Items |-> IF i \in workerBatch[w] THEN TRUE ELSE processed[i]]
  /\ workerPhase' = [workerPhase EXCEPT ![w] = "idle"]
  /\ workerBatch' = [workerBatch EXCEPT ![w] = {}]
  /\ UNCHANGED <<arrived, claimsCount, embeddingStored, lockHolder>>

(* Buggy-only: worker crashes between CommitTx and PostCommitMarkAll *)
PostCommitCrash(w) ==
  /\ ~UseAtomicSingleFlight
  /\ workerPhase[w] = "postCommit"
  /\ workerPhase' = [workerPhase EXCEPT ![w] = "crashed"]
  /\ UNCHANGED <<arrived, processed, claimsCount, embeddingStored, lockHolder, workerBatch>>

Next ==
  \/ \E i \in Items : IngestItem(i)
  \/ \E w \in Workers : StartBatch(w)
  \/ \E w \in Workers : CommitTx(w)
  \/ \E w \in Workers : RollbackTx(w)
  \/ \E w \in Workers : PostCommitMarkAll(w)
  \/ \E w \in Workers : PostCommitCrash(w)

Spec == Init /\ [][Next]_vars

(* Invariant 1: No content item is ever extracted twice into duplicate claims *)
NoDuplicateClaims ==
  \A i \in Items : claimsCount[i] <= 1

(* Invariant 2: Every persisted claim has its freshly computed embedding stored *)
NoDroppedEmbeddings ==
  \A i \in Items : claimsCount[i] > 0 => embeddingStored[i]

(* Invariant 3: A crashed worker never leaves a batch split (relevant marked, noise unmarked) *)
NoSplitBatchAfterCrash ==
  \A w \in Workers :
    workerPhase[w] = "crashed" =>
      \A i \in workerBatch[w] : processed[i]

(* Invariant 4: No unprocessed item ever has stored claims (rollback/atomicity) *)
ClaimsOnlyForProcessedItems ==
  \A i \in Items : claimsCount[i] > 0 => processed[i]

===============================================================================
