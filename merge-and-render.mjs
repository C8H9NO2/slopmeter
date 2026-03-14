#!/usr/bin/env node
/**
 * Merge multiple slopmeter JSON exports and render a combined heatmap.
 * Usage: node merge-and-render.mjs [--dark] [--format png|svg] [--output file] <file1.json> <file2.json> ...
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Parse args
const args = process.argv.slice(2);
let dark = false;
let format = "png";
let output = null;
const files = [];

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--dark") { dark = true; continue; }
  if (args[i] === "--format" || args[i] === "-f") { format = args[++i]; continue; }
  if (args[i] === "--output" || args[i] === "-o") { output = args[++i]; continue; }
  files.push(args[i]);
}

if (files.length === 0) {
  console.error("Usage: node merge-and-render.mjs [--dark] [-f png|svg] [-o output] <file1.json> ...");
  process.exit(1);
}

// Load and merge all JSON files
const allProviderData = new Map(); // provider -> Map<date, {input, output, cache_in, cache_out, total, breakdown: Map<model, totals>}>

for (const file of files) {
  const data = JSON.parse(readFileSync(file, "utf8"));
  for (const provider of data.providers) {
    const pid = provider.provider;
    if (!allProviderData.has(pid)) {
      allProviderData.set(pid, new Map());
    }
    const dayMap = allProviderData.get(pid);
    
    for (const day of provider.daily) {
      if (day.total <= 0 && !(day.displayValue > 0)) continue;
      
      if (!dayMap.has(day.date)) {
        dayMap.set(day.date, {
          input: 0, output: 0,
          cache: { input: 0, output: 0 },
          total: 0,
          breakdown: new Map(),
        });
      }
      const existing = dayMap.get(day.date);
      existing.input += day.input;
      existing.output += day.output;
      existing.cache.input += (day.cache?.input ?? 0);
      existing.cache.output += (day.cache?.output ?? 0);
      existing.total += day.total;
      
      for (const b of (day.breakdown || [])) {
        const model = b.name;
        if (!existing.breakdown.has(model)) {
          existing.breakdown.set(model, { input: 0, output: 0, cache: { input: 0, output: 0 }, total: 0 });
        }
        const m = existing.breakdown.get(model);
        m.input += b.tokens.input;
        m.output += b.tokens.output;
        m.cache.input += (b.tokens.cache?.input ?? 0);
        m.cache.output += (b.tokens.cache?.output ?? 0);
        m.total += b.tokens.total;
      }
    }
  }
}

// Build merged JSON in slopmeter format
const today = new Date();
const startDate = new Date(today);
startDate.setFullYear(startDate.getFullYear() - 1);

function fmt(d) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

const mergedProviders = [];

for (const [pid, dayMap] of allProviderData) {
  const daily = [...dayMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, d]) => ({
      date,
      input: d.input,
      output: d.output,
      cache: d.cache,
      total: d.total,
      breakdown: [...d.breakdown.entries()]
        .sort(([,a],[,b]) => b.total - a.total)
        .map(([name, t]) => ({ name, tokens: t })),
    }));
  
  // Compute insights
  const modelTotals = new Map();
  const recentStart = new Date(today);
  recentStart.setDate(recentStart.getDate() - 29);
  const recentModelTotals = new Map();
  
  for (const day of daily) {
    for (const b of day.breakdown) {
      if (!modelTotals.has(b.name)) modelTotals.set(b.name, 0);
      modelTotals.set(b.name, modelTotals.get(b.name) + b.tokens.total);
      
      if (day.date >= fmt(recentStart)) {
        if (!recentModelTotals.has(b.name)) recentModelTotals.set(b.name, 0);
        recentModelTotals.set(b.name, recentModelTotals.get(b.name) + b.tokens.total);
      }
    }
  }
  
  function topModel(map) {
    let best = null, bestTotal = 0;
    for (const [name, total] of map) {
      if (total > bestTotal) { best = name; bestTotal = total; }
    }
    return best ? { name: best, tokens: { total: bestTotal } } : undefined;
  }
  
  // Streaks
  const activeDates = daily.filter(d => d.total > 0).map(d => d.date);
  let longest = 0, current = 0, running = 1;
  for (let i = 1; i < activeDates.length; i++) {
    const prev = new Date(activeDates[i-1] + 'T00:00:00');
    const curr = new Date(activeDates[i] + 'T00:00:00');
    if (curr - prev === 86400000) { running++; } else { running = 1; }
    if (running > longest) longest = running;
  }
  if (activeDates.length > 0) {
    if (longest === 0) longest = 1;
    current = 1;
    for (let i = activeDates.length - 2; i >= 0; i--) {
      const prev = new Date(activeDates[i] + 'T00:00:00');
      const curr = new Date(activeDates[i+1] + 'T00:00:00');
      if (curr - prev === 86400000) { current++; } else { break; }
    }
    // Check if last active day is today or yesterday
    const lastActive = new Date(activeDates[activeDates.length-1] + 'T00:00:00');
    const todayStart = new Date(today); todayStart.setHours(0,0,0,0);
    if (todayStart - lastActive > 86400000) current = 0;
  }
  
  mergedProviders.push({
    provider: pid,
    daily,
    insights: {
      mostUsedModel: topModel(modelTotals),
      recentMostUsedModel: topModel(recentModelTotals),
      streaks: { longest, current },
    },
  });
}

const mergedJson = {
  version: "2026-03-03",
  start: fmt(startDate),
  end: fmt(today),
  providers: mergedProviders,
};

// Summary
console.log("Merged providers:");
for (const p of mergedProviders) {
  const days = p.daily.filter(d => d.total > 0).length;
  const total = p.daily.reduce((s, d) => s + d.total, 0);
  console.log(`  ${p.provider}: ${days} days, ${total.toLocaleString()} tokens`);
}
const grandTotal = mergedProviders.reduce((s, p) => s + p.daily.reduce((s2, d) => s2 + d.total, 0), 0);
console.log(`  TOTAL: ${grandTotal.toLocaleString()} tokens`);

// Write merged JSON
const mergedPath = resolve("/tmp/merged-all-devices.json");
writeFileSync(mergedPath, JSON.stringify(mergedJson, null, 2));
console.log(`\nMerged JSON: ${mergedPath}`);
