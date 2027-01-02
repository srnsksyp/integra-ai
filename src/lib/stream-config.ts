export interface StreamCredentials {
  videoKey?: string;
  videoSecret?: string;
  chatKey?: string;
  chatSecret?: string;
}

export const streamCredentials = (
  env: Record<string, string | undefined> = process.env
): StreamCredentials => ({
  videoKey: env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY?.trim(),
  videoSecret: env.STREAM_VIDEO_SECRET_KEY?.trim(),
  chatKey: env.NEXT_PUBLIC_STREAM_CHAT_API_KEY?.trim(),
  chatSecret: env.STREAM_CHAT_SECRET_KEY?.trim(),
});

/** Problems an operator must fix. Never includes a key or secret value. */
export function streamConfigProblems({
  videoKey,
  videoSecret,
  chatKey,
  chatSecret,
}: StreamCredentials): string[] {
  const problems: string[] = [];
  if (!videoKey || !videoSecret) problems.push("Stream Video key or secret is missing");
  if (!chatKey || !chatSecret) problems.push("Stream Chat key or secret is missing");
  if (videoKey && videoKey === chatKey && videoSecret !== chatSecret) {
    problems.push("Video and Chat use one Stream app but different secrets");
  }
  if (videoSecret && videoSecret === chatSecret && videoKey !== chatKey) {
    problems.push("Video and Chat are different Stream apps but share a secret");
  }
  return problems;
}

/**
 * Which Stream product's credentials a webhook's API key belongs to. Both are
 * true when one Stream app serves both.
 */
export function webhookSources(
  apiKey: string | null,
  { videoKey, chatKey }: StreamCredentials,
  matches: (provided: string | null, expected?: string) => boolean
) {
  return {
    video: matches(apiKey, videoKey),
    chat: matches(apiKey, chatKey),
  };
}
