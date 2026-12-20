import { describe, expect, test } from "bun:test";
import { compileScss } from "../../../../test-support/compiled-style";

const css = compileScss(new URL("../../../style.scss", import.meta.url)).css
  .replace(/\/\*[\s\S]*?\*\//g, "");
const desktopCss = compileScss(new URL("../../../features/remote-desktop/desktop.scss", import.meta.url)).css
  .replace(/\/\*[\s\S]*?\*\//g, "");

function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth++;
    else if (list[i] === ")") depth--;
    else if (list[i] === "," && depth === 0) {
      out.push(list.slice(from, i).trim().replace(/\s+/g, " "));
      from = i + 1;
    }
  }
  out.push(list.slice(from).trim().replace(/\s+/g, " "));
  return out;
}

function declared(selector: string, sheet = css): string {
  const normalized = sheet.replace(/@[^{]+\{/g, "{");
  return [...normalized.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((match) => splitSelectors(match[1]).includes(selector))
    .map((match) => match[2])
    .join("\n");
}

describe("iOS standalone PWA safe area and full-height viewport", () => {
  test("defines --safe-top with standalone iOS clearance that yields in short landscape", () => {
    const root = declared(":root");
    expect(root).toMatch(/--safe-top-extra:\s*0px/);
    expect(root).toMatch(/--safe-top:\s*calc\(env\(safe-area-inset-top, 0px\) \+ var\(--safe-top-extra\)\)/);
    expect(css).toMatch(/@supports \(-webkit-touch-callout: none\)\s*\{[\s\S]*@media \(display-mode: standalone\)\s*\{[\s\S]*--safe-top-extra:\s*10px/);
    expect(css).toMatch(/@supports \(-webkit-touch-callout: none\)\s*\{[\s\S]*@media \(max-height: 500px\)\s*\{[\s\S]*--safe-top-extra:\s*0px/);
  });

  test("top headers and chrome consume --safe-top instead of raw safe-area-inset-top", () => {
    for (const selector of [
      ".chrome",
      "html[data-kb=open] .chrome",
      ".agent-peek",
      ".herd-head",
      ".workspace-chrome",
      ".inspector-head",
      ".rail-head",
      ".board-shell .board-chrome",
      ".page",
      ".settings-page .topbar",
    ]) {
      expect(declared(selector), selector).toContain("var(--safe-top)");
    }
    expect(declared(".rd-topbar", desktopCss), ".rd-topbar").toContain("var(--safe-top)");
  });

  test("standalone mode sizes root shells to 100vh so no bottom chin appears", () => {
    expect(css).toMatch(/@media \(display-mode: standalone\)\s*\{\s*:root\s*\{[^}]*--vv-height:\s*100vh/);
    expect(css).toMatch(/@media \(display-mode: standalone\)\s*\{\s*html\s*\{[^}]*height:\s*100vh/);
    expect(css).toMatch(/@media \(display-mode: standalone\)\s*\{\s*#app\s*\{[^}]*min-height:\s*100vh/);
    expect(css).toMatch(/@media \(display-mode: standalone\)\s*\{\s*#app\.boot-screen\s*\{[^}]*height:\s*100vh/);
    expect(css).toMatch(/@media \(display-mode: standalone\)\s*\{\s*\.page\.connect-page\s*\{[^}]*min-height:\s*100vh/);
    expect(css).toMatch(/@media \(display-mode: standalone\)\s*\{\s*dialog\.attach-viewer\s*\{[^}]*height:\s*100vh/);
    expect(declared(":root[data-standalone=\"1\"]")).toMatch(/--vv-height:\s*100vh/);
    expect(declared("html[data-standalone=\"1\"] #app")).toMatch(/min-height:\s*100vh/);
  });

  test("keyboard-open drops bottom safe-area padding on compose docks", () => {
    expect(declared("html[data-kb=open] .dock:not(.is-dense)")).toMatch(/padding-bottom:\s*6px/);
    expect(declared("html[data-kb=open] .dock.is-dense")).toMatch(/padding-bottom:\s*4px/);
    expect(declared("html[data-kb=open] .agent-dock")).toMatch(/padding-bottom:\s*10px/);
    expect(declared("html[data-kb=open] .full-terminal-pad")).toMatch(/padding-bottom:\s*6px/);
  });

  test("all bottom-sheet max-height caps use --vv-height and subtract --safe-top", () => {
    for (const selector of [
      "dialog.modal",
      "dialog.modal.help",
      "dialog.modal:where(:not(.popover, .desk-form))",
      "dialog.modal:not(.sheet):where(:not(.popover, .desk-form)) > form",
      "dialog.modal.sheet.is-expandable:where(:not(.popover, .desk-form)) > form",
      "dialog.modal.sheet.is-expandable.is-expanded:where(:not(.popover, .desk-form)) > form",
      "dialog.modal.popover",
      "dialog.modal.create-sheet:where(:not(.popover, .desk-form))",
      ".operation-modal",
      "dialog.modal.operation-modal:not(.sheet):where(:not(.desk-form))",
      "dialog.modal.operation-modal:not(.sheet):where(:not(.desk-form)) > form",
      "dialog.modal.worktree-form-sheet:where(:not(.popover, .desk-form))",
      "dialog.modal.quick-command-sheet:where(:not(.popover, .desk-form))",
      "dialog.modal.sheet.quick-command-sheet > form",
      "dialog.modal.command-palette:where(:not(.desk-form))",
      "dialog.modal.pane-menu-sheet:where(:not(.popover, .desk-form))",
      "dialog.modal.pane-menu-sheet:where(:not(.popover, .desk-form)) > form",
      "dialog.modal.pair-code-sheet:where(:not(.desk-form))",
    ]) {
      const body = declared(selector);
      expect(body, selector).toContain("var(--vv-height, 100dvh)");
      expect(body, selector).toContain("var(--safe-top, 0px)");
    }

    for (const selector of [
      "dialog.modal:where(:not(.popover, .desk-form))",
      "dialog.modal.create-sheet:where(:not(.popover, .desk-form))",
      "dialog.modal.operation-modal:not(.sheet):where(:not(.desk-form))",
      "dialog.modal.worktree-form-sheet:where(:not(.popover, .desk-form))",
      "dialog.modal.quick-command-sheet:where(:not(.popover, .desk-form))",
      "dialog.modal.command-palette:where(:not(.desk-form))",
      "dialog.modal.pane-menu-sheet:where(:not(.popover, .desk-form))",
      "dialog.modal.pair-code-sheet:where(:not(.desk-form))",
    ]) {
      expect(declared(selector), selector).toMatch(/margin-bottom:\s*var\(--kb, 0px\)/);
    }
  });

  test("desk views respect safe-area insets and keep compose text >= 16px on touch", () => {
    const mainPages = declared(".main-settings");
    expect(mainPages).toContain("var(--safe-top, 0px)");
    expect(mainPages).toContain("env(safe-area-inset-bottom, 0px)");
    expect(declared(".main-unreachable")).toContain("var(--safe-top, 0px)");

    expect(declared(".desk .dock-form textarea")).toMatch(/font-size:\s*15px/);
    expect(css).toMatch(/@media \(hover: hover\) and \(pointer: fine\)\s*\{[^}]*\.desk \.dock-form textarea,\s*\.desk \.full-terminal-compose-form textarea\s*\{\s*font-size:\s*15px/);
    expect(declared(".rail .card.in-board")).toContain("var(--in-board-ground)");
    expect(declared(".rail .card.in-board")).not.toContain("#141b26");
  });
});
