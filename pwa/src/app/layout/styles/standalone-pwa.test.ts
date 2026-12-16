import { describe, expect, test } from "bun:test";
import { compileScss } from "../../../../test-support/compiled-style";

const css = compileScss(new URL("../../../style.scss", import.meta.url)).css
  .replace(/\/\*[\s\S]*?\*\//g, "");
const desktopCss = compileScss(new URL("../../../features/remote-desktop/desktop.scss", import.meta.url)).css
  .replace(/\/\*[\s\S]*?\*\//g, "");

function declared(selector: string, sheet = css): string {
  return [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((match) => match[1].split(",").map((part) => part.trim().replace(/\s+/g, " ")).includes(selector))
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
});
