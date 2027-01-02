import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ShareUnavailableState } from "../ui/components/share-unavailable-state";
import {
  PublicShareView,
  SharePasscodeForm,
} from "../ui/components/public-share-view";

(globalThis as { React?: typeof React }).React = React;

describe("Public share UI components (#362)", () => {
  it("renders read-only summary, toggled sections, passcode form, and unavailable state safely", () => {
    const html = renderToStaticMarkup(
      React.createElement(PublicShareView, {
        data: {
          meetingTitle: "Q1 Stakeholder Sync",
          summary: "### Key Outcomes\nApproved budget.\n<script>alert(1)</script>",
          shareLabel: "Board recap",
          completedAt: "2026-12-30T10:00:00.000Z",
          redacted: true,
          includeDecisions: true,
          includeTasks: false,
          decisions: [
            {
              type: "decision",
              text: "Launch beta on Friday",
              status: "resolved",
              ownerName: "Ada",
            },
          ],
          tasks: [
            {
              title: "Hidden task",
              description: "Should not render",
              status: "open",
              priority: "high",
            },
          ],
        },
      })
    );

    assert.match(html, /Read-only shared summary/);
    assert.match(html, /Q1 Stakeholder Sync/);
    assert.match(html, /PII redaction applied/);
    assert.match(html, /Launch beta on Friday/);
    assert.doesNotMatch(html, /Hidden task/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);

    const passcodeHtml = renderToStaticMarkup(
      React.createElement(SharePasscodeForm, {
        token: "sample-token",
      })
    );
    assert.match(passcodeHtml, /Passcode required/);
    assert.match(passcodeHtml, /Unlock summary/);
    assert.doesNotMatch(passcodeHtml, /Board recap/);

    const unavailableHtml = renderToStaticMarkup(
      React.createElement(ShareUnavailableState, {})
    );
    assert.match(unavailableHtml, /Share link unavailable/);
  });
});
