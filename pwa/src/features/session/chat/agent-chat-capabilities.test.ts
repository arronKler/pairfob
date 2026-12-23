import { afterEach, expect, test } from "bun:test";
import "../../../../test-support/boot-dom";
import { NO_OPERATION_CAPABILITIES } from "../../../lib/operations";
import { applyCapabilities, clearCapabilities } from "../../operations/capabilities-store";
import { canEnterAgentChat } from "./agent-chat-controller";

afterEach(() => clearCapabilities());

test("a codex pane enters agent chat only when the runtime can bind a transcript", () => {
  applyCapabilities({ ...NO_OPERATION_CAPABILITIES, prompt_agent: true }, []);
  expect(canEnterAgentChat({ agent: "codex", hasAgent: true, historyAvailable: false })).toBeFalse();

  applyCapabilities({ ...NO_OPERATION_CAPABILITIES, history: true, prompt_agent: true }, []);
  expect(canEnterAgentChat({ agent: "codex", hasAgent: true, historyAvailable: true })).toBeTrue();
});

test("hc chat needs a bound agent even when another terminal has history", () => {
  applyCapabilities({ ...NO_OPERATION_CAPABILITIES, history: true, prompt_agent: true }, []);
  const terminal = { terminalId: "t1", agent: "claude", hasAgent: true, historyAvailable: false };
  expect(canEnterAgentChat(terminal)).toBeFalse();
  expect(canEnterAgentChat({ ...terminal, agent: "codex" })).toBeFalse();
  expect(canEnterAgentChat({ ...terminal, agentInstanceId: "bound" })).toBeTrue();
  expect(canEnterAgentChat({ ...terminal, agentInstanceId: "bound", historyAvailable: true })).toBeTrue();
  expect(canEnterAgentChat({ agent: "claude", hasAgent: true })).toBeTrue();
});
