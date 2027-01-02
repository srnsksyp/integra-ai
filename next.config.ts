import type { NextConfig } from "next";

const reportOnlyCspDirectives = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self' https://accounts.google.com https://github.com",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: https://*.stream-io-cdn.com https://*.getstream.io https://lh3.googleusercontent.com https://avatars.githubusercontent.com https://api.dicebear.com",
  "media-src 'self' blob: https://*.stream-io-cdn.com https://*.getstream.io",
  "connect-src 'self' https://*.stream-io-api.com wss://*.stream-io-api.com https://*.stream-io-video.com wss://*.stream-io-video.com https://*.getstream.io wss://*.getstream.io https://api.openai.com wss://api.openai.com",
  "worker-src 'self' blob:",
];

export const securityHeaders = [
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "Referrer-Policy",
    value: "strict-origin-when-cross-origin",
  },
  {
    key: "X-Frame-Options",
    value: "DENY",
  },
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(self), display-capture=(self)",
  },
  {
    key: "Content-Security-Policy-Report-Only",
    value: reportOnlyCspDirectives.join("; "),
  },
];

const SHARE_SECURITY_HEADERS = [
  { key: "Cache-Control", value: "private, no-store, no-cache, must-revalidate" },
  { key: "Pragma", value: "no-cache" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Robots-Tag", value: "noindex, nofollow" },
];

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
      {
        source: "/share/:path*",
        headers: SHARE_SECURITY_HEADERS,
      },
      {
        source: "/api/share/:path*",
        headers: SHARE_SECURITY_HEADERS,
      },
    ];
  },
};

export default nextConfig;
