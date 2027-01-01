/** An explicit checkbox action, tied to the session that performed it. */
export type AssignmentIntent = { actorId: string; checked: boolean };

/** The untouched checkbox always reflects the current session and task. */
export function assignmentEditState(
  assigneeId: string | null,
  userId: string | undefined,
  intent: AssignmentIntent | null,
): { checked: boolean; patch: { assigneeId?: string | null } } {
  const assignedToSelf = Boolean(userId) && assigneeId === userId;
  if (!userId || !intent || intent.actorId !== userId) {
    return { checked: assignedToSelf, patch: {} };
  }
  return {
    checked: intent.checked,
    patch: intent.checked === assignedToSelf ? {} : { assigneeId: intent.checked ? userId : null },
  };
}
