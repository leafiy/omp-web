import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { ChatInput, ModelErrorBanner, ModelScopeWarningBanner, filterModelOptions, buildSlashCommandLayout, slashCommandsForEngine } = await jiti.import("./ChatInput.tsx");
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");

test("ordinary file drafts render removable cards outside the textarea and enable file-only sends", async () => {
  const { setDraft, clearDraft } = await jiti.import("../lib/draft-store.ts");
  const key = "attachment-render-test";
  setDraft(key, { value: "", images: [], files: [{ name: "review.csv", path: "/project/.omp-web-attachment-a/review.csv", size: 12 }] });
  try {
    const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
      React.createElement(ChatInput, { draftKey: key, onSend() {}, onAbort() {}, isStreaming: false })));
    assert.match(html, /data-file-attachment/);
    assert.match(html, /aria-label="Remove attachment: review.csv"/);
    assert.match(html, />review.csv</);
    assert.match(html, /<textarea[^>]*><\/textarea>/);
    assert.doesNotMatch(html, /&lt;file-attachment&gt;|\[@review.csv\]/);
    const sendButton = html.match(/<button[^>]*class="sf-send-btn"[^>]*>/)?.[0];
    assert.ok(sendButton, "send button is present");
    assert.doesNotMatch(sendButton, /disabled/);
    const running = renderToStaticMarkup(React.createElement(I18nProvider, null,
      React.createElement(ChatInput, { draftKey: key, onSend() {}, onAbort() {}, onSteer() {}, onFollowUp() {}, isStreaming: true })));
    for (const label of ["Steer", "Follow-up"]) {
      const button = running.match(new RegExp('<button[^>]*aria-label="' + label + '"[^>]*>'))?.[0];
      assert.ok(button, label);
      assert.doesNotMatch(button, /disabled/);
    }
  } finally { clearDraft(key); }
});

test("renders the upstream model error", () => {
  const html = renderToStaticMarkup(
    React.createElement(ModelErrorBanner, {
      error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
    }),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Model error/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(renderToStaticMarkup(React.createElement(ModelErrorBanner, { error: null })), "");
});

test("renders enabledModels scope warnings", () => {
  const html = renderToStaticMarkup(
    React.createElement(ModelScopeWarningBanner, {
      warnings: ['No models match pattern "ghost-gateway/*"'],
    }),
  );

  assert.match(html, /Model scope warning/);
  assert.match(html, /ghost-gateway/);
  assert.equal(renderToStaticMarkup(React.createElement(ModelScopeWarningBanner, { warnings: [] })), "");
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onModelChange() {},
        isStreaming: false,
        modelError: "Invalid models.json schema",
        modelList: [],
        modelNames: {},
      }),
    ),
  );

  assert.match(html, />No models</);
  assert.match(html, /title="No available models"/);
});

test("slash-command layout keeps Claude native commands in their own group", () => {
  const native = { name: "review", description: "Review project changes", source: "claude", argumentHint: "<path>" };
  const web = { name: "copy", description: "Copy the last response", source: "builtin" };
  const layout = buildSlashCommandLayout([native, web], {});
  assert.deepEqual(layout.commands, [web, native]);
  assert.deepEqual(layout.groups.map((group) => group.source), ["builtin", "claude"]);
  assert.deepEqual(layout.groups.flatMap((group) => group.items.map((item) => item.index)), [0, 1]);
});

test("Claude native commands replace web aliases and bypass extended-chat filtering", () => {
  const native = ["usage", "compact", "help", "review"].map((name) => ({ name, source: "claude", description: name }));
  const commands = slashCommandsForEngine("claude", native);
  for (const command of native) assert.deepEqual(commands.filter((row) => row.name === command.name), [command]);
  assert.equal(commands.some((row) => row.name === "reload"), false);
  assert.ok(commands.some((row) => row.name === "restart" && row.source === "builtin"));
  const pi = slashCommandsForEngine("pi", []);
  assert.ok(pi.some((row) => row.name === "reload"));
  assert.ok(!pi.some((row) => row.name === "restart"));
  assert.equal(commands.some((row) => row.name === "session"), false);
  assert.ok(commands.some((row) => row.source === "builtin" && row.name === "copy"));
  assert.deepEqual(slashCommandsForEngine("claude", native, true), native);
  assert.ok(!slashCommandsForEngine("codex", []).some((row) => row.name === "compact"));
  assert.ok(slashCommandsForEngine("omp", []).some((row) => row.name === "compact"));
});

test("filters model options by name and id", () => {
  const options = [
    { provider: "ollama", modelId: "qwen3:latest", name: "Qwen 3" },
    { provider: "anthropic", modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { provider: "openai", modelId: "gpt-5.4", name: "GPT-5.4" },
  ];

  assert.deepEqual(filterModelOptions(options, "QWEN"), [options[0]]);
  assert.deepEqual(filterModelOptions(options, "claude-sonnet"), [options[1]]);
  assert.equal(filterModelOptions(options, "OpenAI").length, 0);
  assert.equal(filterModelOptions(options, "anthropic/claude").length, 0);
  assert.equal(filterModelOptions(options, "missing").length, 0);
  assert.equal(filterModelOptions(options, "  "), options);
});

test("renders compact errors above the input as a wrapping alert", () => {
  const error = "Compaction failed: OpenAI API error (403): <html>request forbidden</html>";
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        onCompact() {},
        isStreaming: false,
        compactError: error,
      }),
    ),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Compaction failed: OpenAI API error/);
  assert.match(html, /&lt;html&gt;request forbidden&lt;\/html&gt;/);
  assert.match(html, /white-space:pre-wrap/);
  assert.ok(html.indexOf('role="alert"') < html.indexOf("<textarea"));
});
