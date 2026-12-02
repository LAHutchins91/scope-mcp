import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";
import { SCOPE_VERSION } from "../src/version.js";
import { installPublicPages } from "../src/public-pages.js";

const read = (file: string) => readFileSync(file, "utf8");

describe("packaging", () => {
  it.each([
    ["https://scope-continuity2.vercel.app", "https://scope-continuity2.vercel.app/mcp"],
    ["https://scope-continuity2.vercel.app/", "https://scope-continuity2.vercel.app/mcp"],
    // Synthetic test origin only; H1 has not selected a future production host.
    ["https://scope-test.invalid/", "https://scope-test.invalid/mcp"],
    ["http://localhost:3000", "http://localhost:3000/mcp"],
    // Exercise every escaped character so a configured value cannot become markup.
    ["https://scope-test.invalid/<svg onload=\"alert(1)\">&'", "https://scope-test.invalid/&lt;svg onload=&quot;alert(1)&quot;&gt;&amp;&#39;/mcp"],
  ])("renders the configured Grok support address for %s", async (baseUrl, expected) => {
    const app = express();
    installPublicPages(app, baseUrl, "", "");
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/support`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain(`Paste <code>${expected}</code>`);
      if (!baseUrl.startsWith("https://scope-continuity2.vercel.app")) {
        expect(html).not.toContain("https://scope-continuity2.vercel.app/mcp");
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("matches the Scope registry, image, and maintainer list", () => {
    const glama = JSON.parse(read("glama.json")) as { maintainers: string[] };
    expect(glama.maintainers).toEqual(["LAHutchins91"]);
    const server = JSON.parse(read("server.json")) as {
      name: string;
      version: string;
      websiteUrl?: string;
      icons?: Array<{ src: string; mimeType?: string }>;
      remotes: Array<{ type: string; url: string }>;
    };
    expect(server.name).toBe("io.github.LAHutchins91/scope");
    // The registry publication has its own version; it is not the server runtime version.
    expect(server.version).toBe("1.0.3");
    expect(server.websiteUrl).toBe("https://ouroborosapps.com/docs/scope");
    expect(server.icons).toEqual([
      {
        src: "https://scope-continuity2.vercel.app/logo.jpg",
        mimeType: "image/jpeg",
      },
    ]);
    expect(server.remotes).toEqual([{ type: "streamable-http", url: "https://scope-continuity2.vercel.app/mcp" }]);
    const license = read("LICENSE");
    expect(license).toMatch(/^MIT License\r?\n/);
    expect(license).toContain("Copyright (c) 2026 Lawrence Hutchins");
    expect(readFileSync("logo.jpg").subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))).toBe(true);
    const docker = read("Dockerfile");
    expect(docker).toContain("FROM node:22-alpine AS build");
    expect(docker).toContain("USER node");
    expect(docker).toContain("EXPOSE 3000");
    expect(docker).toContain('CMD ["node", "dist/src/server.js"]');
    const pkg = JSON.parse(read("package.json")) as { version: string; scripts: { start: string } };
    expect(pkg.version).toBe(SCOPE_VERSION);
    expect(pkg.scripts.start).toBe("node dist/src/server.js");
  });

  it("does not print a dollar amount in the README or server pages", () => {
    const files = ["README.md", "server.json", "glama.json"];
    const source = ["src", "README.md"].flatMap((entry) => entry.endsWith(".md") ? [read(entry)] : []);
    const pageSource = read("src/public-pages.ts") + read("src/connect-page.ts") + read("src/plugin-auth.ts") + read("src/scope-tools.ts") + read("src/scope-policy.ts") + read("src/access.ts");
    const blob = files.map(read).join("\n") + pageSource + source.join("\n");
    expect(blob).not.toMatch(/\$\s*\d/);
    expect(blob.toLowerCase()).not.toContain("dollar");
    const readme = read("README.md");
    for (const phrase of ["ChatGPT", "Claude", "Gemini", "Grok", "Cursor", "OAuth", "14-day trial", "dynamic client registration"]) {
      expect(readme).toContain(phrase);
    }
    expect(readme).toContain("Do not paste an API key or password into a header");
    expect(readme).not.toContain("Authorization:");
  });
});
