export function isLiveChatParticipant(
  status: string,
  agentId: string | null,
  userId: string,
  participants: readonly { user: { id: string } }[] | undefined,
): boolean {
  return status === "active" && !!agentId && userId !== agentId &&
    (participants ?? []).some((participant) => participant.user.id === userId);
}
