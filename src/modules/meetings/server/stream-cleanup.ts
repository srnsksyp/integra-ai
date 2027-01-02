interface StreamRemover {
  deleteChatChannel(meetingId: string): Promise<unknown>;
  deleteCall(meetingId: string): Promise<unknown>;
}

/**
 * Remove the chat channel and call of meetings whose rows are already gone.
 * One failure does not stop the rest; failed IDs are returned and logged.
 */
export async function removeMeetingStreamResources(
  meetingIds: string[],
  remover: StreamRemover
): Promise<string[]> {
  const failed: string[] = [];
  for (const meetingId of meetingIds) {
    const results = await Promise.allSettled([
      remover.deleteChatChannel(meetingId),
      remover.deleteCall(meetingId),
    ]);
    if (results.some((result) => result.status === "rejected")) {
      failed.push(meetingId);
    }
  }
  if (failed.length > 0) {
    console.error("Stream cleanup failed for deleted meetings", {
      meetingIds: failed,
    });
  }
  return failed;
}
