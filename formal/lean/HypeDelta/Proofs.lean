/-
  Machine-checked proofs over the production TypeScript state tables exported
  to `HypeDelta.GeneratedTables`. Pure Lean 4 (no Mathlib, zero `sorry`s).
-/

import HypeDelta.GeneratedTables

namespace HypeDelta

/-- 1. Prediction transition table has exact expected cardinality (7 states x 7 events = 49). -/
theorem prediction_table_cardinality :
    predictionTransitionTable.length = allPredictionStates.length * allPredictionEvents.length := by
  decide

/-- 2. Exhaustiveness: every (PredictionState, PredictionEvent) pair has a unique transition rule. -/
theorem prediction_table_total_and_unique :
    allPredictionStates.all (fun s =>
      allPredictionEvents.all (fun e =>
        (predictionTransitionTable.filter (fun r => r.fromState == s && r.event == e)).length == 1
      )
    ) = true := by
  decide

/-- 3. Disallowed transitions never mutate the prediction state. -/
theorem prediction_disallowed_preserves_state :
    predictionTransitionTable.all (fun r =>
      (!r.allowed) == false || (r.nextState == r.fromState)
    ) = true := by
  decide

/-- 4. Terminal verdict protection: resolved verdicts cannot silently overwrite into another verdict without explicit `reopen`. -/
theorem resolved_verdicts_protected :
    predictionTransitionTable.all (fun r =>
      if isResolvedState r.fromState && r.event != .reopen then
        (!r.allowed) && (r.nextState == r.fromState)
      else
        true
    ) = true := by
  decide

/-- 5. Pending states (`unreviewed`, `tooEarly`) can transition via every assessment event. -/
theorem pending_states_accept_all_assessments :
    predictionTransitionTable.all (fun r =>
      if (!isResolvedState r.fromState) && r.event != .reopen then
        r.allowed
      else
        true
    ) = true := by
  decide

/-- 6. Explicit `reopen` from any resolved state always succeeds, returns to `unreviewed`, and clears `resolved`. -/
theorem reopen_resets_every_resolved_verdict :
    allPredictionStates.all (fun s =>
      if isResolvedState s then
        match lookupPredictionRule s .reopen with
        | some r => r.allowed && r.nextState == .unreviewed && (!r.resolved)
        | none => false
      else
        true
    ) = true := by
  decide

/-- 7. Every row's `resolved` flag agrees with `isResolvedState nextState`. -/
theorem prediction_resolved_flag_consistent :
    predictionTransitionTable.all (fun r =>
      r.resolved == isResolvedState r.nextState
    ) = true := by
  decide

/-- 8. Operation conflict matrix is total and unique over all (opA, opB) pairs (4 x 4 = 16). -/
theorem operation_conflict_table_total :
    operationConflictTable.length = allOperationIds.length * allOperationIds.length
    ∧ allOperationIds.all (fun a =>
        allOperationIds.all (fun b =>
          (operationConflictTable.filter (fun r => r.opA == a && r.opB == b)).length == 1
        )
      ) = true := by
  decide

/-- 9. Single-flight reflexivity: every operation conflicts with itself. -/
theorem operation_conflicts_reflexive :
    allOperationIds.all (fun op => operationsConflict op op) = true := by
  decide

/-- 10. Symmetry: conflict relation is symmetric across all operation pairs. -/
theorem operation_conflicts_symmetric :
    allOperationIds.all (fun a =>
      allOperationIds.all (fun b =>
        operationsConflict a b == operationsConflict b a
      )
    ) = true := by
  decide

/-- 11. Pipeline exclusivity: `pipeline` conflicts with every operation (including itself). -/
theorem pipeline_conflicts_with_all_operations :
    allOperationIds.all (fun op =>
      operationsConflict .pipeline op && operationsConflict op .pipeline
    ) = true := by
  decide

/-- 12. Any two operations allowed concurrently are distinct and never include `pipeline`, nor (`process`, `synthesize`). -/
theorem concurrent_operations_sound :
    allOperationIds.all (fun a =>
      allOperationIds.all (fun b =>
        if !operationsConflict a b then
          a != b && a != .pipeline && b != .pipeline &&
          !(a == .process && b == .synthesize) &&
          !(a == .synthesize && b == .process)
        else
          true
      )
    ) = true := by
  decide

/-- 13. Slot transition table is total (3 x 3 = 9) and `running` + `timeout` transitions to `terminating` while retaining the lock. -/
theorem slot_table_total_and_timeout_retains_lock :
    operationSlotTable.length = allSlotStates.length * allSlotEvents.length
    ∧ allSlotStates.all (fun s =>
        allSlotEvents.all (fun e =>
          (operationSlotTable.filter (fun r => r.fromState == s && r.event == e)).length == 1
        )
      ) = true
    ∧ (match lookupSlotRule .running .timeout with
       | some r => r.allowed && r.nextState == .terminating && r.occupiesLock
       | none => false) = true := by
  decide

/-- 14. Terminating slots reject re-acquisition until explicit `release`, and idle slots reject `timeout`/`release`. -/
theorem slot_safety_boundaries :
    (match lookupSlotRule .terminating .acquire with
     | some r => (!r.allowed) && r.nextState == .terminating && r.occupiesLock
     | none => false) = true
    ∧ (match lookupSlotRule .terminating .release with
       | some r => r.allowed && r.nextState == .idle && (!r.occupiesLock)
       | none => false) = true
    ∧ (match lookupSlotRule .idle .timeout with
       | some r => (!r.allowed) && r.nextState == .idle && (!r.occupiesLock)
       | none => false) = true
    ∧ (match lookupSlotRule .idle .release with
       | some r => (!r.allowed) && r.nextState == .idle && (!r.occupiesLock)
       | none => false) = true := by
  decide

end HypeDelta

-- Axiom audit: every kernel-verified `decide` theorem must depend on zero custom/trust axioms
#print axioms HypeDelta.prediction_table_cardinality
#print axioms HypeDelta.prediction_table_total_and_unique
#print axioms HypeDelta.prediction_disallowed_preserves_state
#print axioms HypeDelta.resolved_verdicts_protected
#print axioms HypeDelta.pending_states_accept_all_assessments
#print axioms HypeDelta.reopen_resets_every_resolved_verdict
#print axioms HypeDelta.prediction_resolved_flag_consistent
#print axioms HypeDelta.operation_conflict_table_total
#print axioms HypeDelta.operation_conflicts_reflexive
#print axioms HypeDelta.operation_conflicts_symmetric
#print axioms HypeDelta.pipeline_conflicts_with_all_operations
#print axioms HypeDelta.concurrent_operations_sound
#print axioms HypeDelta.slot_table_total_and_timeout_retains_lock
#print axioms HypeDelta.slot_safety_boundaries
