import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli, type CliIo } from "../src/index.js";
import { createMaterialFixture, createStudioFixture } from "./glb-fixture.js";

function createIo(): CliIo & { stdoutText: string[]; stderrText: string[] } {
  const stdoutText: string[] = [];
  const stderrText: string[] = [];
  return {
    stdoutText,
    stderrText,
    stdout: (message: string) => stdoutText.push(message),
    stderr: (message: string) => stderrText.push(message),
  };
}

function tempDirectory(): string {
  return mkdtempSync(join(tmpdir(), "glb2svg-"));
}

function writeInput(directory: string, bytes: Uint8Array): string {
  const input = join(directory, "input.glb");
  writeFileSync(input, bytes);
  return input;
}

describe("runCli", () => {
  it("writes the SVG file and returns 0", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createStudioFixture());
    const output = join(directory, "output.svg");
    const io = createIo();
    expect(await runCli([input, output], io)).toBe(0);
    const svg = readFileSync(output, "utf8");
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg.endsWith("\n")).toBe(true);
    expect(io.stderrText).toEqual([]);
  });

  it("writes byte-identical files on repeated runs", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createStudioFixture());
    const first = join(directory, "first.svg");
    const second = join(directory, "second.svg");
    const io = createIo();
    expect(await runCli([input, first], io)).toBe(0);
    expect(await runCli([input, second], io)).toBe(0);
    expect(readFileSync(first, "utf8")).toBe(readFileSync(second, "utf8"));
  });

  it("returns 2 on usage errors", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createStudioFixture());
    const io = createIo();
    expect(await runCli([], io)).toBe(2);
    expect(await runCli([input], io)).toBe(2);
    expect(await runCli([input, join(directory, "a.svg"), "--nope"], io)).toBe(2);
    expect(
      await runCli([input, join(directory, "b.svg"), "--width", "zero"], io),
    ).toBe(2);
    expect(io.stderrText.length).toBeGreaterThan(0);
  });

  it("returns 1 when the input cannot be rendered", async () => {
    const directory = tempDirectory();
    const input = join(directory, "broken.glb");
    writeFileSync(input, "not a glb");
    const output = join(directory, "broken.svg");
    const io = createIo();
    expect(await runCli([input, output], io)).toBe(1);
    expect(io.stderrText.length).toBeGreaterThan(0);
  });

  it("returns 0 for --help and prints the usage text", async () => {
    const io = createIo();
    expect(await runCli(["--help"], io)).toBe(0);
    const usage = io.stdoutText.join("\n");
    expect(usage).toContain("Usage: glb2svg");
    expect(usage).toContain("--views");
    expect(usage).toContain("--layout");
    expect(usage).toContain("--dimensions");
    expect(usage).toContain("--fills");
  });

  it("honors prefix and viewBox options", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createStudioFixture());
    const output = join(directory, "custom.svg");
    const io = createIo();
    expect(
      await runCli(
        [
          input,
          output,
          "--class-prefix",
          "custom-",
          "--css-variable-prefix",
          "custom-",
          "--width",
          "300",
          "--height",
          "150",
        ],
        io,
      ),
    ).toBe(0);
    const svg = readFileSync(output, "utf8");
    expect(svg).toContain('viewBox="-150 -75 300 150"');
    expect(svg).toContain("custom-body");
    expect(svg).toContain("var(--custom-body-0)");
  });

  it("creates missing output directories", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createStudioFixture());
    const output = join(directory, "nested", "deep", "output.svg");
    const io = createIo();
    expect(await runCli([input, output], io)).toBe(0);
    expect(readFileSync(output, "utf8").startsWith("<svg")).toBe(true);
  });

  it("renders exactly two panels for --views front,side", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createStudioFixture());
    const output = join(directory, "views.svg");
    const io = createIo();
    expect(
      await runCli([input, output, "--views", "front,side"], io),
    ).toBe(0);
    const svg = readFileSync(output, "utf8");
    expect((svg.match(/data-view="/g) ?? []).length).toBe(2);
    expect(svg).toContain(">front</text>");
    expect(svg).toContain(">side</text>");
  });

  it("renders a four-view sheet with --layout sheet", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createStudioFixture());
    const output = join(directory, "sheet.svg");
    const io = createIo();
    expect(
      await runCli(
        [input, output, "--layout", "sheet", "--views", "front,top,side,iso"],
        io,
      ),
    ).toBe(0);
    const svg = readFileSync(output, "utf8");
    expect((svg.match(/data-view="/g) ?? []).length).toBe(4);
    for (const view of ["front", "top", "side", "iso"]) {
      expect(svg).toContain(`>${view}</text>`);
    }
  });

  it("adds dimension labels only with --dimensions", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createStudioFixture());
    const plainOutput = join(directory, "plain.svg");
    const dimensionOutput = join(directory, "dimensions.svg");
    const io = createIo();
    expect(await runCli([input, plainOutput], io)).toBe(0);
    expect(await runCli([input, dimensionOutput, "--dimensions"], io)).toBe(0);
    const plain = readFileSync(plainOutput, "utf8");
    const dimensions = readFileSync(dimensionOutput, "utf8");
    expect(plain).not.toMatch(/\d+(?:\.\d+)? mm/);
    expect(dimensions).toMatch(/\d+(?:\.\d+)? mm/);
    expect(dimensions).toContain("1500 mm");
  });

  it("rejects unknown views and layouts with exit code 2", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createStudioFixture());
    const io = createIo();
    expect(
      await runCli([input, join(directory, "a.svg"), "--views", "banana"], io),
    ).toBe(2);
    expect(
      await runCli([input, join(directory, "b.svg"), "--views", "front,"], io),
    ).toBe(0);
    expect(
      await runCli([input, join(directory, "c.svg"), "--layout", "grid"], io),
    ).toBe(2);
    expect(
      await runCli([input, join(directory, "d.svg"), "--views", ","], io),
    ).toBe(2);
    expect(io.stderrText.length).toBeGreaterThan(0);
  });

  it("honors --fills material and keeps --fills role byte-identical to the default", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createMaterialFixture());
    const defaultOutput = join(directory, "default.svg");
    const roleOutput = join(directory, "role.svg");
    const materialOutput = join(directory, "material.svg");
    const io = createIo();
    expect(await runCli([input, defaultOutput], io)).toBe(0);
    expect(await runCli([input, roleOutput, "--fills", "role"], io)).toBe(0);
    expect(
      await runCli([input, materialOutput, "--fills", "material"], io),
    ).toBe(0);
    const defaultSvg = readFileSync(defaultOutput, "utf8");
    expect(readFileSync(roleOutput, "utf8")).toBe(defaultSvg);
    const materialSvg = readFileSync(materialOutput, "utf8");
    expect(materialSvg).toContain('fill="#bc0000"');
    expect(materialSvg).toContain('fill="#00bcff"');
    expect(materialSvg).not.toBe(defaultSvg);
    expect(io.stderrText).toEqual([]);
  });

  it("rejects unknown fill modes with exit code 2", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createMaterialFixture());
    const io = createIo();
    expect(
      await runCli([input, join(directory, "a.svg"), "--fills", "banana"], io),
    ).toBe(2);
    expect(
      await runCli([input, join(directory, "b.svg"), "--fills"], io),
    ).toBe(2);
    expect(
      await runCli([input, join(directory, "c.svg"), "--fills", "role"], io),
    ).toBe(0);
    expect(
      await runCli([input, join(directory, "d.svg"), "--fills=material"], io),
    ).toBe(0);
    expect(io.stderrText.length).toBeGreaterThan(0);
  });
});

describe("batch mode", () => {
  it("converts a directory recursively with a manifest", async () => {
    const directory = tempDirectory();
    const models = join(directory, "models");
    mkdirSync(join(models, "nested"), { recursive: true });
    writeFileSync(join(models, "a.glb"), createStudioFixture());
    writeFileSync(join(models, "nested", "b.glb"), createStudioFixture());
    writeFileSync(join(models, "notes.txt"), "skip");
    const outDir = join(directory, "out");
    const manifest = join(directory, "manifest.json");
    const io = createIo();

    expect(
      await runCli(
        [models, "--out-dir", outDir, "--recursive", "--manifest", manifest],
        io,
      ),
    ).toBe(0);

    const a = readFileSync(join(outDir, "a.svg"), "utf8");
    const b = readFileSync(join(outDir, "nested", "b.svg"), "utf8");
    expect(a.startsWith("<svg")).toBe(true);
    expect(b.startsWith("<svg")).toBe(true);

    const entries = JSON.parse(readFileSync(manifest, "utf8")) as Array<{
      input: string;
      output: string;
      sha256: string;
    }>;
    expect(entries).toHaveLength(2);
    expect(entries[0]!.input).toBe(join(models, "a.glb"));
    expect(entries[0]!.sha256).toBe(
      createHash("sha256").update(a).digest("hex"),
    );
    expect(io.stderrText).toEqual([]);
  });

  it("skips nested directories without --recursive", async () => {
    const directory = tempDirectory();
    const models = join(directory, "models");
    mkdirSync(join(models, "nested"), { recursive: true });
    writeFileSync(join(models, "a.glb"), createStudioFixture());
    writeFileSync(join(models, "nested", "b.glb"), createStudioFixture());
    const outDir = join(directory, "out");
    const io = createIo();

    expect(await runCli([models, "--out-dir", outDir], io)).toBe(0);
    expect(readFileSync(join(outDir, "a.svg"), "utf8").startsWith("<svg")).toBe(
      true,
    );
    expect(() => readFileSync(join(outDir, "nested", "b.svg"))).toThrow();
  });

  it("accepts several file inputs", async () => {
    const directory = tempDirectory();
    const first = join(directory, "first.glb");
    const second = join(directory, "second.glb");
    writeFileSync(first, createStudioFixture());
    writeFileSync(second, createMaterialFixture());
    const outDir = join(directory, "out");
    const io = createIo();

    expect(await runCli([first, second, "--out-dir", outDir], io)).toBe(0);
    expect(readFileSync(join(outDir, "first.svg"), "utf8")).toContain("<svg");
    expect(readFileSync(join(outDir, "second.svg"), "utf8")).toContain("<svg");
  });

  it("continues after a broken file and returns 1", async () => {
    const directory = tempDirectory();
    const good = join(directory, "good.glb");
    const broken = join(directory, "broken.glb");
    writeFileSync(good, createStudioFixture());
    writeFileSync(broken, "not a glb");
    const outDir = join(directory, "out");
    const io = createIo();

    expect(await runCli([good, broken, "--out-dir", outDir], io)).toBe(1);
    expect(readFileSync(join(outDir, "good.svg"), "utf8")).toContain("<svg");
    expect(io.stderrText.some((line) => line.includes("broken.glb"))).toBe(
      true,
    );
  });

  it("rejects two inputs that map to one output", async () => {
    const directory = tempDirectory();
    const first = join(directory, "one");
    const second = join(directory, "two");
    mkdirSync(first);
    mkdirSync(second);
    writeFileSync(join(first, "same.glb"), createStudioFixture());
    writeFileSync(join(second, "same.glb"), createStudioFixture());
    const io = createIo();

    expect(
      await runCli(
        [join(first, "same.glb"), join(second, "same.glb"), "--out-dir", join(directory, "out")],
        io,
      ),
    ).toBe(2);
    expect(io.stderrText.some((line) => line.includes("same output"))).toBe(
      true,
    );
  });

  it("requires --out-dir for batch options", async () => {
    const directory = tempDirectory();
    const input = writeInput(directory, createStudioFixture());
    const output = join(directory, "output.svg");
    const io = createIo();

    expect(
      await runCli([input, output, "--manifest", join(directory, "m.json")], io),
    ).toBe(2);
    expect(await runCli([input, output, "--recursive"], io)).toBe(2);
  });
});
