import { describe, expect, it } from "vitest";
import { render } from "../src/prerender";

describe("professional workspace first screen", () => {
  it("puts the existing six configuration sections in a named navigation landmark", () => {
    const html = render();
    expect(html).toContain('aria-label="配置工作台导航"');
    for (const name of ["开始", "节点", "代理组", "分流", "Tailscale", "设置"]) {
      expect(html).toContain(name);
    }
    expect(html).toContain('aria-label="设置分类"');
  });

  it("keeps the original export and node import paths and never prerenders the config itself", () => {
    const html = render();
    for (const label of ["脱敏复制", "复制完整配置", "下载", "粘贴节点", "提取节点并重新生成", "只换节点"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('aria-label="生成的 config.json"');
    expect(html).not.toContain('data-line="0"');
  });
});
