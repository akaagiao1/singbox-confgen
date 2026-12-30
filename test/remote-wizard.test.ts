import { describe, expect, it } from "vitest";
import {
  FAULT_LAYERS,
  deploySteps,
  mergeRemoteFragment,
  parseAllowedSource,
  remoteWizardBlockers,
  remoteWizardFragment,
  revokeSteps,
  type RemoteWizardInput,
} from "../src/remote-wizard";

const ready: RemoteWizardInput = {
  endpointTag: "ts",
  magicDnsName: "win-example.tailnet-example.ts.net",
  allowedSource: "100.64.0.10",
  listenAddress: "172.19.0.1",
  listenPort: 443,
  clashController: "127.0.0.1:9090",
  clashSecretSet: true,
  kernelVersion: "1.15",
};

describe("allowed source parsing", () => {
  it("requires a single /32 and never defaults open", () => {
    expect(parseAllowedSource("")).toMatchObject({ ok: false });
    expect(parseAllowedSource("100.64.0.0/24")).toMatchObject({ ok: false });
    expect(parseAllowedSource("0.0.0.0/0")).toMatchObject({ ok: false });
    expect(parseAllowedSource("0.0.0.0")).toMatchObject({ ok: false });
    expect(parseAllowedSource("example.com")).toMatchObject({ ok: false });
    expect(parseAllowedSource("100.64.0.10")).toEqual({ ok: true, cidr: "100.64.0.10/32", ip: "100.64.0.10" });
    expect(parseAllowedSource("100.64.0.10/32")).toEqual({ ok: true, cidr: "100.64.0.10/32", ip: "100.64.0.10" });
  });
});

describe("wizard blockers", () => {
  it("is ready with the verified-combination inputs", () => {
    expect(remoteWizardBlockers(ready)).toEqual([]);
  });

  it("blocks missing source, bad MagicDNS name and invalid port", () => {
    expect(remoteWizardBlockers({ ...ready, allowedSource: "" }).join()).toContain("允许来源必填");
    expect(remoteWizardBlockers({ ...ready, magicDnsName: "win" }).join()).toContain("MagicDNS");
    expect(remoteWizardBlockers({ ...ready, listenPort: 70000 }).join()).toContain("70000");
    expect(remoteWizardBlockers({ ...ready, endpointTag: "" }).join()).toContain("tailnet");
  });

  it("blocks a wildcard TLS listen address and kernel 1.14 (D5)", () => {
    expect(remoteWizardBlockers({ ...ready, listenAddress: "0.0.0.0" }).join()).toContain("0.0.0.0");
    expect(remoteWizardBlockers({ ...ready, listenAddress: "0.0.0.0" }).join()).toContain("所有地址");
    const kernel = remoteWizardBlockers({ ...ready, kernelVersion: "1.14" }).join();
    expect(kernel).toContain("1.14");
    expect(kernel).toContain("1.15.0-beta.7");
  });

  it("blocks a non-loopback Clash API and a missing secret", () => {
    expect(remoteWizardBlockers({ ...ready, clashController: "0.0.0.0:9090" }).join()).toContain("非回环");
    expect(remoteWizardBlockers({ ...ready, clashController: "" }).join()).toContain("还没开启");
    expect(remoteWizardBlockers({ ...ready, clashSecretSet: false }).join()).toContain("secret");
  });
});

describe("controlled fragment", () => {
  it("is a Tailscale certificate provider plus a user-less Trojan fallback to loopback", () => {
    const fragment = remoteWizardFragment(ready);
    expect(fragment.certificate_providers).toEqual([{ type: "tailscale", tag: "remote-manage-cert", endpoint: "ts" }]);
    const inbound = fragment.inbounds[0];
    expect(inbound.type).toBe("trojan");
    expect(inbound.users).toEqual([]); // no general proxy users
    expect(inbound.listen).toBe("172.19.0.1");
    expect(inbound.listen_port).toBe(443);
    expect(inbound.tls).toMatchObject({ enabled: true, server_name: "win-example.tailnet-example.ts.net", certificate_provider: "remote-manage-cert" });
    expect(inbound.fallback).toEqual({ server: "127.0.0.1", server_port: 9090 });
  });

  it("follows the configured Clash API port", () => {
    const fragment = remoteWizardFragment({ ...ready, clashController: "127.0.0.1:19090" });
    expect(fragment.inbounds[0].fallback.server_port).toBe(19090);
  });

  it("merges append-only and refuses to stack a second copy", () => {
    const base = {
      inbounds: [{ type: "tun", tag: "tun-in" }],
      outbounds: [{ type: "direct", tag: "direct" }],
      experimental: { clash_api: { external_controller: "127.0.0.1:9090", secret: "x" } },
    };
    const merged = mergeRemoteFragment(base, ready);
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.config.inbounds.map((i: { tag: string }) => i.tag)).toEqual(["tun-in", "remote-manage-in"]);
      expect(merged.config.outbounds).toEqual(base.outbounds);
      expect(mergeRemoteFragment(merged.config, ready).ok).toBe(false);
    }
    expect(base.inbounds).toHaveLength(1);
  });
});

describe("PowerShell steps", () => {
  it("interpolates only validated values and never a real secret", () => {
    const steps = deploySteps(ready);
    const text = steps.map((s) => `${s.title}\n${s.command}\n${s.note}`).join("\n");
    expect(text).toContain("-RemoteAddress 100.64.0.10/32");
    expect(text).toContain("https://win-example.tailnet-example.ts.net:443/version");
    expect(text).toContain("Authorization: Bearer <Clash API secret>");
    expect(text).toContain("sing-box check");
    // Hostile input cannot break out of the command: it fails validation and falls back.
    const hostile = deploySteps({ ...ready, allowedSource: '100.64.0.10"; Remove-Item C:\\', magicDnsName: 'x"; evil' });
    const hostileText = hostile.map((s) => s.command).join("\n");
    expect(hostileText).not.toContain("Remove-Item");
    expect(hostileText).not.toContain("evil");
  });

  it("revocation removes the firewall rule and the fragment", () => {
    const text = revokeSteps(ready).map((s) => `${s.command}\n${s.note}`).join("\n");
    expect(text).toContain("Remove-NetFirewallRule");
    expect(text).toContain("remote-manage-in");
    expect(text).toContain("remote-manage-cert");
  });

  it("fault layers separate CONNECT 200, 401, query and write verification", () => {
    const text = FAULT_LAYERS.map((l) => `${l.symptom} ${l.meaning}`).join("\n");
    expect(text).toContain("CONNECT 返回 200");
    expect(text).toContain("不等于管理成功");
    expect(text).toContain("401");
    expect(text).toContain("认证层");
    expect(text).toContain("/proxies");
    expect(text).toContain("写操作");
  });
});
