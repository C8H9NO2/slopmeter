import { homedir } from "node:os";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { UsageSummary } from "../interfaces";
import {
  DEFAULT_FILE_PROCESS_CONCURRENCY,
  DEFAULT_MAX_JSONL_RECORD_BYTES,
  FILE_PROCESS_CONCURRENCY_ENV,
  MAX_JSONL_RECORD_BYTES_ENV,
  type JsonlRecordDecision,
  type DailyTotalsByDate,
  type DailyTokenTotals,
  type ModelTokenTotals,
  addDailyTokenTotals,
  addModelTokenTotals,
  createUsageSummary,
  getPositiveIntegerEnv,
  getRecentWindowStart,
  listFilesRecursive,
  mergeDailyTotalsByDate,
  mergeModelTotals,
  normalizeModelName,
  readJsonlRecords,
  runWithConcurrency,
} from "./utils";

const CLASSIFICATION_PREFIX_BYTES = 16 * 1024;

interface OpenClawSessionUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
}

interface OpenClawSessionMessage {
  role?: string;
  model?: string;
  usage?: OpenClawSessionUsage;
}

interface OpenClawSessionEntry {
  type?: string;
  timestamp?: string;
  message?: OpenClawSessionMessage;
}

interface OpenClawCronUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

interface OpenClawCronEntry {
  ts?: number;
  action?: string;
  model?: string;
  usage?: OpenClawCronUsage;
}

interface OpenClawFileResult {
  totals: DailyTotalsByDate;
  modelTotals: Map<string, ModelTokenTotals>;
  recentModelTotals: Map<string, ModelTokenTotals>;
}

function getOpenClawHome() {
  const envHome = process.env.OPENCLAW_HOME?.trim();

  return envHome ? resolve(envHome) : join(homedir(), ".openclaw");
}

function extractModelShortName(model: string) {
  const lastSlash = model.lastIndexOf("/");

  return lastSlash >= 0 ? model.slice(lastSlash + 1) : model;
}

function classifySessionRecord(prefix: string): JsonlRecordDecision<void> {
  if (
    prefix.includes('"type":"message"') &&
    prefix.includes('"role":"assistant"')
  ) {
    return { kind: "keep", classification: undefined };
  }

  return { kind: "skip" };
}

function classifyCronRecord(prefix: string): JsonlRecordDecision<void> {
  if (
    prefix.includes('"action":"finished"') &&
    prefix.includes('"usage"')
  ) {
    return { kind: "keep", classification: undefined };
  }

  return { kind: "skip" };
}

async function processSessionFile(
  filePath: string,
  start: Date,
  end: Date,
  recentStart: Date,
  maxRecordBytes: number,
): Promise<OpenClawFileResult> {
  const totals: DailyTotalsByDate = new Map();
  const modelTotals = new Map<string, ModelTokenTotals>();
  const recentModelTotals = new Map<string, ModelTokenTotals>();

  for await (const record of readJsonlRecords(filePath, {
    classificationPrefixBytes: CLASSIFICATION_PREFIX_BYTES,
    classify: classifySessionRecord,
    maxRecordBytes,
    oversizedErrorMessage: ({ filePath, lineNumber, maxRecordBytes }) =>
      `Relevant OpenClaw record exceeds ${maxRecordBytes} bytes in ${filePath}:${lineNumber}. Increase ${MAX_JSONL_RECORD_BYTES_ENV} to process this file.`,
  })) {
    let entry: OpenClawSessionEntry;

    try {
      entry = JSON.parse(record.rawLine) as OpenClawSessionEntry;
    } catch {
      continue;
    }

    if (entry.type !== "message" || entry.message?.role !== "assistant") {
      continue;
    }

    const usage = entry.message.usage;

    if (!usage) {
      continue;
    }

    const model = entry.message.model;

    if (model === "delivery-mirror") {
      continue;
    }

    const timestamp = entry.timestamp ? new Date(entry.timestamp) : null;

    if (!timestamp || Number.isNaN(timestamp.getTime())) {
      continue;
    }

    if (timestamp < start || timestamp > end) {
      continue;
    }

    const cacheRead = usage.cacheRead ?? 0;
    const cacheWrite = usage.cacheWrite ?? 0;
    const input = (usage.input ?? 0) + cacheRead;
    const output = (usage.output ?? 0) + cacheWrite;
    const total = usage.totalTokens ?? input + output;

    const tokenTotals: DailyTokenTotals = {
      input,
      output,
      cache: { input: cacheRead, output: cacheWrite },
      total,
    };

    if (tokenTotals.total <= 0) {
      continue;
    }

    const normalizedModelName = model
      ? normalizeModelName(extractModelShortName(model))
      : undefined;

    addDailyTokenTotals(totals, timestamp, tokenTotals, normalizedModelName);

    if (!normalizedModelName) {
      continue;
    }

    addModelTokenTotals(modelTotals, normalizedModelName, tokenTotals);

    if (timestamp >= recentStart) {
      addModelTokenTotals(recentModelTotals, normalizedModelName, tokenTotals);
    }
  }

  return { totals, modelTotals, recentModelTotals };
}

async function processCronFile(
  filePath: string,
  start: Date,
  end: Date,
  recentStart: Date,
  maxRecordBytes: number,
): Promise<OpenClawFileResult> {
  const totals: DailyTotalsByDate = new Map();
  const modelTotals = new Map<string, ModelTokenTotals>();
  const recentModelTotals = new Map<string, ModelTokenTotals>();

  for await (const record of readJsonlRecords(filePath, {
    classificationPrefixBytes: CLASSIFICATION_PREFIX_BYTES,
    classify: classifyCronRecord,
    maxRecordBytes,
    oversizedErrorMessage: ({ filePath, lineNumber, maxRecordBytes }) =>
      `Relevant OpenClaw cron record exceeds ${maxRecordBytes} bytes in ${filePath}:${lineNumber}. Increase ${MAX_JSONL_RECORD_BYTES_ENV} to process this file.`,
  })) {
    let entry: OpenClawCronEntry;

    try {
      entry = JSON.parse(record.rawLine) as OpenClawCronEntry;
    } catch {
      continue;
    }

    if (entry.action !== "finished" || !entry.usage) {
      continue;
    }

    if (typeof entry.ts !== "number") {
      continue;
    }

    const timestamp = new Date(entry.ts);

    if (Number.isNaN(timestamp.getTime())) {
      continue;
    }

    if (timestamp < start || timestamp > end) {
      continue;
    }

    const input = entry.usage.input_tokens ?? 0;
    const output = entry.usage.output_tokens ?? 0;
    const total = entry.usage.total_tokens ?? input + output;

    const tokenTotals: DailyTokenTotals = {
      input,
      output,
      cache: { input: 0, output: 0 },
      total,
    };

    if (tokenTotals.total <= 0) {
      continue;
    }

    const normalizedModelName = entry.model
      ? normalizeModelName(extractModelShortName(entry.model))
      : undefined;

    addDailyTokenTotals(totals, timestamp, tokenTotals, normalizedModelName);

    if (!normalizedModelName) {
      continue;
    }

    addModelTokenTotals(modelTotals, normalizedModelName, tokenTotals);

    if (timestamp >= recentStart) {
      addModelTokenTotals(recentModelTotals, normalizedModelName, tokenTotals);
    }
  }

  return { totals, modelTotals, recentModelTotals };
}

/**
 * List JSONL files including reset files (e.g. xxx.jsonl.reset.2026-02-17T...).
 * OpenClaw renames old session files on /new or /reset but they still contain
 * valid JSONL usage data.
 */
async function listJsonlFilesIncludingReset(rootDir: string) {
  const files: string[] = [];
  const stack = [rootDir];

  while (stack.length > 0) {
    const currentDir = stack.pop()!;

    let entries;

    try {
      entries = await readdir(currentDir, {
        withFileTypes: true,
        encoding: "utf8",
      });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);

      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }

      // Match both "xxx.jsonl" and "xxx.jsonl.reset.TIMESTAMP"
      if (entry.isFile() && (entry.name.endsWith(".jsonl") || entry.name.includes(".jsonl.reset."))) {
        files.push(fullPath);
      }
    }
  }

  return files.sort((left, right) => left.localeCompare(right));
}

export async function loadOpenClawRows(
  start: Date,
  end: Date,
): Promise<UsageSummary> {
  const openClawHome = getOpenClawHome();
  const sessionFiles = await listJsonlFilesIncludingReset(
    join(openClawHome, "agents"),
  );
  const cronFiles = await listFilesRecursive(
    join(openClawHome, "cron", "runs"),
    ".jsonl",
  );

  const allFiles = [
    ...sessionFiles.map((f) => ({ path: f, kind: "session" as const })),
    ...cronFiles.map((f) => ({ path: f, kind: "cron" as const })),
  ];

  const totals: DailyTotalsByDate = new Map();
  const modelTotals = new Map<string, ModelTokenTotals>();
  const recentModelTotals = new Map<string, ModelTokenTotals>();
  const recentStart = getRecentWindowStart(end, 30);
  const maxRecordBytes = getPositiveIntegerEnv(
    MAX_JSONL_RECORD_BYTES_ENV,
    DEFAULT_MAX_JSONL_RECORD_BYTES,
  );
  const fileConcurrency = getPositiveIntegerEnv(
    FILE_PROCESS_CONCURRENCY_ENV,
    DEFAULT_FILE_PROCESS_CONCURRENCY,
  );
  const results = new Array<OpenClawFileResult>(allFiles.length);

  await runWithConcurrency(allFiles, fileConcurrency, async (file, index) => {
    results[index] =
      file.kind === "session"
        ? await processSessionFile(
            file.path,
            start,
            end,
            recentStart,
            maxRecordBytes,
          )
        : await processCronFile(
            file.path,
            start,
            end,
            recentStart,
            maxRecordBytes,
          );
  });

  for (const result of results) {
    mergeDailyTotalsByDate(totals, result.totals);
    mergeModelTotals(modelTotals, result.modelTotals);
    mergeModelTotals(recentModelTotals, result.recentModelTotals);
  }

  return createUsageSummary(
    "openclaw",
    totals,
    modelTotals,
    recentModelTotals,
    end,
  );
}
