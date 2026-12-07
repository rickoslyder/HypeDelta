---------------------------- MODULE OperationLease ----------------------------
(*
 * Models: src/core/operation-coordinator.ts, apps/web/src/lib/cli-runner.ts, apps/web/src/app/api/admin/pipeline/route.ts
 *
 * Formal model of HypeDelta's CLI operation lease & pipeline coordination protocol.
 *
 * Scope Boundary (Single-Process Locking):
 * - This model verifies single-process in-memory mutual exclusion within the web
 *   server's `OperationCoordinator` instance managing spawned CLI child processes.
 * - Cross-process / cross-container serialization between the web server's spawned
 *   CLI commands and the separate worker scheduler container is enforced at the
 *   database layer via PostgreSQL session advisory locks (`withAdvisoryLock` in
 *   `src/storage.ts`), not by this in-memory coordinator alone.
 *
 * Compares:
 * - Fixed  (UseFencedLease = TRUE):  Atomic conflict-aware acquire, direct `tsx`
 *                                    detached process-group spawning, `terminating`
 *                                    state holds lock across `SIGTERM` -> `SIGKILL`
 *                                    escalation strictly until OS child `"close"`
 *                                    exit (never pre-exit), generation-fenced release,
 *                                    and continuous `pipeline` lease whose stage
 *                                    timeouts propagate `markTerminating("pipeline")`.
 * - Buggy  (UseFencedLease = FALSE): Pre-hardening `cli-runner.ts` behavior where
 *                                    timeout deletes the lock before child exit and
 *                                    un-fenced `close` can clobber a newer lease.
 *)

EXTENDS Integers, FiniteSets

CONSTANTS
  Workers,          \* e.g. {"w1", "w2"}
  Ops,              \* {"fetch", "process", "synthesize", "pipeline"}
  MaxGen,           \* Bound generation counter for finite state space
  UseFencedLease    \* TRUE for fixed implementation, FALSE for buggy baseline

VARIABLES
  slotState,        \* [Ops -> {"idle", "running", "terminating"}]
  slotOwner,        \* [Ops -> Workers \cup {"none"}]
  slotToken,        \* [Ops -> 0..MaxGen]
  workerState,      \* [Workers -> {"idle", "running", "zombie"}]
  workerOp,         \* [Workers -> Ops \cup {"none"}]
  workerToken,      \* [Workers -> 0..MaxGen]
  workerStage,      \* [Workers -> 0..3] (for multi-stage pipeline)
  nextToken         \* 1..(MaxGen + 1)

vars == <<slotState, slotOwner, slotToken, workerState, workerOp, workerToken, workerStage, nextToken>>

Conflicts(a, b) ==
  \/ a = b
  \/ a = "pipeline"
  \/ b = "pipeline"
  \/ (a = "process" /\ b = "synthesize")
  \/ (a = "synthesize" /\ b = "process")

SlotOccupied(op) == slotState[op] # "idle"

HasConflict(op) ==
  \E other \in Ops : SlotOccupied(other) /\ Conflicts(op, other)

TypeOK ==
  /\ slotState \in [Ops -> {"idle", "running", "terminating"}]
  /\ slotOwner \in [Ops -> Workers \cup {"none"}]
  /\ slotToken \in [Ops -> 0..MaxGen]
  /\ workerState \in [Workers -> {"idle", "running", "zombie"}]
  /\ workerOp \in [Workers -> Ops \cup {"none"}]
  /\ workerToken \in [Workers -> 0..MaxGen]
  /\ workerStage \in [Workers -> 0..3]
  /\ nextToken \in 1..(MaxGen + 1)

Init ==
  /\ slotState = [op \in Ops |-> "idle"]
  /\ slotOwner = [op \in Ops |-> "none"]
  /\ slotToken = [op \in Ops |-> 0]
  /\ workerState = [w \in Workers |-> "idle"]
  /\ workerOp = [w \in Workers |-> "none"]
  /\ workerToken = [w \in Workers |-> 0]
  /\ workerStage = [w \in Workers |-> 0]
  /\ nextToken = 1

(* Worker acquires an operation lease *)
Acquire(w, op) ==
  /\ workerState[w] = "idle"
  /\ nextToken <= MaxGen
  /\ ~HasConflict(op)
  /\ slotState' = [slotState EXCEPT ![op] = "running"]
  /\ slotOwner' = [slotOwner EXCEPT ![op] = w]
  /\ slotToken' = [slotToken EXCEPT ![op] = nextToken]
  /\ workerState' = [workerState EXCEPT ![w] = "running"]
  /\ workerOp' = [workerOp EXCEPT ![w] = op]
  /\ workerToken' = [workerToken EXCEPT ![w] = nextToken]
  /\ workerStage' = [workerStage EXCEPT ![w] = IF op = "pipeline" THEN 1 ELSE 0]
  /\ nextToken' = nextToken + 1

(* Pipeline worker advances across stages 1 -> 2 -> 3 while holding its lease *)
AdvancePipelineStage(w) ==
  /\ workerState[w] = "running"
  /\ workerOp[w] = "pipeline"
  /\ workerStage[w] \in {1, 2}
  /\ workerStage' = [workerStage EXCEPT ![w] = @ + 1]
  /\ UNCHANGED <<slotState, slotOwner, slotToken, workerState, workerOp, workerToken, nextToken>>

(* Timeout fires while worker is running: sends SIGTERM, child becomes zombie until OS exit *)
Timeout(w) ==
  /\ workerState[w] = "running"
  /\ LET op == workerOp[w] IN
     /\ workerState' = [workerState EXCEPT ![w] = "zombie"]
     /\ IF UseFencedLease THEN
          \* Fixed: transition slot to `terminating`, keeping the lock held!
          /\ slotState' = [slotState EXCEPT ![op] = "terminating"]
          /\ UNCHANGED <<slotOwner, slotToken>>
        ELSE
          \* Buggy: pre-hardening cli-runner deleted the lock immediately before child exit!
          /\ slotState' = [slotState EXCEPT ![op] = "idle"]
          /\ slotOwner' = [slotOwner EXCEPT ![op] = "none"]
          /\ slotToken' = [slotToken EXCEPT ![op] = 0]
     /\ UNCHANGED <<workerOp, workerToken, workerStage, nextToken>>

(* Child process exits cleanly or after SIGTERM/SIGKILL (`close` event) *)
ChildExit(w) ==
  /\ workerState[w] \in {"running", "zombie"}
  /\ LET op == workerOp[w]
         tok == workerToken[w] IN
     /\ workerState' = [workerState EXCEPT ![w] = "idle"]
     /\ workerOp' = [workerOp EXCEPT ![w] = "none"]
     /\ workerToken' = [workerToken EXCEPT ![w] = 0]
     /\ workerStage' = [workerStage EXCEPT ![w] = 0]
     /\ IF UseFencedLease THEN
          \* Fixed: generation-fenced release only deletes if token matches!
          IF slotToken[op] = tok THEN
            /\ slotState' = [slotState EXCEPT ![op] = "idle"]
            /\ slotOwner' = [slotOwner EXCEPT ![op] = "none"]
            /\ slotToken' = [slotToken EXCEPT ![op] = 0]
          ELSE
            UNCHANGED <<slotState, slotOwner, slotToken>>
        ELSE
          \* Buggy: un-fenced delete clobbers any newer holder's lock!
          /\ slotState' = [slotState EXCEPT ![op] = "idle"]
          /\ slotOwner' = [slotOwner EXCEPT ![op] = "none"]
          /\ slotToken' = [slotToken EXCEPT ![op] = 0]
     /\ UNCHANGED nextToken

Next ==
  \/ \E w \in Workers, op \in Ops : Acquire(w, op)
  \/ \E w \in Workers : AdvancePipelineStage(w)
  \/ \E w \in Workers : Timeout(w)
  \/ \E w \in Workers : ChildExit(w)

Spec == Init /\ [][Next]_vars

(* Safety Invariant 1: No two live (running or zombie) workers ever run conflicting ops *)
NoConflictingActiveWorkers ==
  \A w1, w2 \in Workers :
    (w1 # w2 /\ workerState[w1] # "idle" /\ workerState[w2] # "idle")
      => ~Conflicts(workerOp[w1], workerOp[w2])

(* Safety Invariant 2: Every actively running worker still owns its slot's lock (no clobber) *)
NoStaleLockClobber ==
  \A w \in Workers :
    workerState[w] = "running" =>
      /\ slotState[workerOp[w]] = "running"
      /\ slotOwner[workerOp[w]] = w
      /\ slotToken[workerOp[w]] = workerToken[w]

(* Safety Invariant 3: A terminating zombie still keeps its slot occupied *)
ZombieHoldsTerminatingSlot ==
  \A w \in Workers :
    workerState[w] = "zombie" =>
      /\ slotState[workerOp[w]] = "terminating"
      /\ slotOwner[workerOp[w]] = w

===============================================================================
