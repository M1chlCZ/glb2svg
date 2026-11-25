import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isFillMode } from "./fills.js";
import { renderGlbToSvg, isViewName, type RenderOptions, type ViewName } from "./render.js";

/**
 * Sinks that the CLI writes to. Tests can supply collectors instead of the
 * process streams.
 */
export interface CliIo {
  stdout: (message: string) => void;
  stderr: (message: string) => void;
}

/**
 * One converted file in a batch manifest.
 */
export interface BatchManifestEntry {
  /** Absolute path of the source GLB file. */
  input: string;
  /** Absolute path of the written SVG file. */
  output: string;
  /** SHA-256 of the written SVG contents. */
  sha256: string;
}

/**
 * Usage text that the CLI prints for `--help` and usage errors.
 */
export const CLI_USAGE = `Usage: glb2svg <input.glb> <output.svg> [options]
       glb2svg <input...> --out-dir <directory> [options]

Options:
  --class-prefix <prefix>         CSS class prefix (default: glb2svg-)
  --css-variable-prefix <prefix>  CSS custom-property prefix (default: --glb2svg-)
  --width <pixels>                SVG viewBox width (default: 512)
  --height <pixels>               SVG viewBox height (default: 512)
  --views <list>                  Views to render: front,top,side,iso (default: iso)
  --layout <mode>                 Panel layout: single or sheet (default: single)
  --dimensions                    Draw width, height and depth dimensions
  --fills <mode>                  Fill source: role or material (default: role)
  --out-dir <directory>           Convert every input into this directory
  --recursive                     Include GLB files in subdirectories
  --manifest <file>               Write a JSON manifest of a batch
  --help                          Show this message`;

const defaultIo: CliIo = {
  stdout: (message) => process.stdout.write(`${message}\n`),
  stderr: (message) => process.stderr.write(`${message}\n`),
};

interface ParsedArguments {
  positionals: string[];
  outDir?: string;
  recursive: boolean;
  manifest?: string;
  options: RenderOptions;
}

interface BatchJob {
  input: string;
  output: string;
}

class UsageError extends Error {}

function splitOption(argument: string): [string, string | undefined] {
  const separator = argument.indexOf("=");
  if (separator === -1) return [argument, undefined];
  return [argument.slice(0, separator), argument.slice(separator + 1)];
}

function optionValue(
  inlineValue: string | undefined,
  argv: string[],
  index: number,
  name: string,
): [string, number] {
  if (inlineValue !== undefined) return [inlineValue, index];
  const value = argv[index + 1];
  if (value === undefined) {
    throw new UsageError(`Missing value for ${name}.`);
  }
  return [value, index + 1];
}

function parseArguments(argv: string[]): ParsedArguments {
  const positionals: string[] = [];
  const options: RenderOptions = {};
  let outDir: string | undefined;
  let manifest: string | undefined;
  let recursive = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith("-")) {
      positionals.push(argument);
      continue;
    }
    const [name, inlineValue] = splitOption(argument);
    if (name === "--class-prefix") {
      const [value, next] = optionValue(inlineValue, argv, index, name);
      options.classPrefix = value;
      index = next;
    } else if (name === "--css-variable-prefix") {
      const [value, next] = optionValue(inlineValue, argv, index, name);
      options.cssVariablePrefix = value;
      index = next;
    } else if (name === "--width" || name === "--height") {
      const [value, next] = optionValue(inlineValue, argv, index, name);
      const pixels = Number(value);
      if (!Number.isFinite(pixels) || pixels <= 0) {
        throw new UsageError(`${name} expects a positive number.`);
      }
      if (name === "--width") options.width = pixels;
      else options.height = pixels;
      index = next;
    } else if (name === "--views") {
      const [value, next] = optionValue(inlineValue, argv, index, name);
      const views: ViewName[] = [];
      for (const candidate of value.split(",").map((part) => part.trim())) {
        if (candidate === "") continue;
        if (!isViewName(candidate)) {
          throw new UsageError(`Unknown view: ${candidate}.`);
        }
        views.push(candidate);
      }
      if (views.length === 0) {
        throw new UsageError("--views expects at least one view.");
      }
      options.views = views;
      index = next;
    } else if (name === "--layout") {
      const [value, next] = optionValue(inlineValue, argv, index, name);
      if (value !== "single" && value !== "sheet") {
        throw new UsageError("--layout expects single or sheet.");
      }
      options.layout = value;
      index = next;
    } else if (name === "--dimensions") {
      if (inlineValue !== undefined) {
        throw new UsageError("--dimensions takes no value.");
      }
      options.showDimensions = true;
    } else if (name === "--fills") {
      const [value, next] = optionValue(inlineValue, argv, index, name);
      if (!isFillMode(value)) {
        throw new UsageError("--fills expects role or material.");
      }
      options.fills = value;
      index = next;
    } else if (name === "--out-dir") {
      const [value, next] = optionValue(inlineValue, argv, index, name);
      if (value === "") {
        throw new UsageError("--out-dir expects a directory.");
      }
      outDir = value;
      index = next;
    } else if (name === "--manifest") {
      const [value, next] = optionValue(inlineValue, argv, index, name);
      if (value === "") {
        throw new UsageError("--manifest expects a file.");
      }
      manifest = value;
      index = next;
    } else if (name === "--recursive") {
      if (inlineValue !== undefined) {
        throw new UsageError("--recursive takes no value.");
      }
      recursive = true;
    } else {
      throw new UsageError(`Unknown option: ${argument}`);
    }
  }

  if (outDir === undefined) {
    if (positionals.length !== 2) {
      throw new UsageError(
        "Expected an input GLB path and an output SVG path.",
      );
    }
    if (recursive) {
      throw new UsageError("--recursive requires --out-dir.");
    }
    if (manifest !== undefined) {
      throw new UsageError("--manifest requires --out-dir.");
    }
  } else if (positionals.length === 0) {
    throw new UsageError("Expected at least one input with --out-dir.");
  }

  return { positionals, outDir, recursive, manifest, options };
}

function walkDirectory(directory: string, recursive: boolean, files: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (recursive) walkDirectory(full, recursive, files);
      continue;
    }
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".glb")) {
      files.push(full);
    }
  }
}

function collectJobs(parsed: ParsedArguments): BatchJob[] {
  const outDir = resolve(parsed.outDir!);
  const jobs: BatchJob[] = [];
  const outputs = new Set<string>();

  const addJob = (input: string, output: string): void => {
    if (outputs.has(output)) {
      throw new UsageError(`Two inputs map to the same output: ${output}.`);
    }
    outputs.add(output);
    jobs.push({ input, output });
  };

  for (const candidate of parsed.positionals) {
    const input = resolve(candidate);
    let stat;
    try {
      stat = statSync(input);
    } catch {
      throw new UsageError(`Input not found: ${candidate}.`);
    }
    if (stat.isDirectory()) {
      const files: string[] = [];
      walkDirectory(input, parsed.recursive, files);
      files.sort();
      for (const file of files) {
        const relativePath = relative(input, file).replace(/\.glb$/i, ".svg");
        addJob(file, join(outDir, relativePath));
      }
      continue;
    }
    if (!input.toLowerCase().endsWith(".glb")) {
      throw new UsageError(`Not a GLB file: ${candidate}.`);
    }
    const name = basename(input).replace(/\.glb$/i, ".svg");
    addJob(input, join(outDir, name));
  }

  if (jobs.length === 0) {
    throw new UsageError("No GLB files found.");
  }
  return jobs;
}

function writeFileAtomic(target: string, contents: string): void {
  const directory = dirname(target);
  mkdirSync(directory, { recursive: true });
  const temporary = join(
    directory,
    `.${basename(target)}.${randomUUID()}.tmp`,
  );
  try {
    writeFileSync(temporary, contents);
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

async function runBatch(
  parsed: ParsedArguments,
  io: CliIo,
): Promise<number> {
  let jobs: BatchJob[];
  try {
    jobs = collectJobs(parsed);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(error.message);
      io.stderr(CLI_USAGE);
      return 2;
    }
    throw error;
  }

  const entries: BatchManifestEntry[] = [];
  const errors: string[] = [];
  for (const job of jobs) {
    try {
      const bytes = readFileSync(job.input);
      const svg = await renderGlbToSvg(bytes, parsed.options);
      const contents = `${svg}\n`;
      writeFileAtomic(job.output, contents);
      entries.push({
        input: job.input,
        output: job.output,
        sha256: createHash("sha256").update(contents).digest("hex"),
      });
      io.stdout(`${job.input} -> ${job.output}`);
    } catch (error) {
      errors.push(
        `${job.input}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (parsed.manifest !== undefined) {
    try {
      writeFileAtomic(
        resolve(parsed.manifest),
        `${JSON.stringify(entries, null, 2)}\n`,
      );
    } catch (error) {
      errors.push(
        `${parsed.manifest}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  for (const error of errors) io.stderr(error);
  return errors.length === 0 ? 0 : 1;
}

/**
 * Runs the command-line interface and returns its exit code.
 *
 * `0` means success, `1` means an input could not be rendered and `2` means
 * the arguments are invalid. The SVG file is written through a temporary file
 * in the target directory and an atomic rename. In batch mode the command
 * continues after a failed file and returns `1` when any input failed.
 *
 * @param argv Arguments without the `node` and script entries.
 * @param io Optional output sinks, used by tests.
 * @returns The process exit code.
 */
export async function runCli(
  argv: string[],
  io: CliIo = defaultIo,
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(CLI_USAGE);
    return 0;
  }

  let parsed: ParsedArguments;
  try {
    parsed = parseArguments(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(error.message);
      io.stderr(CLI_USAGE);
      return 2;
    }
    throw error;
  }

  if (parsed.outDir !== undefined) {
    return runBatch(parsed, io);
  }

  try {
    const bytes = readFileSync(resolve(parsed.positionals[0]!));
    const svg = await renderGlbToSvg(bytes, parsed.options);
    writeFileAtomic(resolve(parsed.positionals[1]!), `${svg}\n`);
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }

  return 0;
}
