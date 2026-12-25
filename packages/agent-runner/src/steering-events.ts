import {
  trackerIssueEventsBytes,
  type TrackerIssueEvent,
  type TrackerIssueEventPage,
} from "@lorenz/domain";

import { issueEventsPrompt } from "./prompt.js";

export function freshSteeringEvents(
  events: TrackerIssueEvent[],
  seenTs: ReadonlySet<string>,
  snapshotCursorTs: string | null | undefined,
): { fresh: TrackerIssueEvent[]; invalidTs: string[] } {
  const batchTs = new Set<string>();
  const invalidTs: string[] = [];
  const fresh = events
    .filter((event) => {
      if (!positiveDecimalOrderingKey(event.ts)) {
        invalidTs.push(event.ts);
        return false;
      }
      if (
        snapshotCursorTs !== null &&
        snapshotCursorTs !== undefined &&
        compareSteeringTs(event.ts, snapshotCursorTs) <= 0
      ) {
        return false;
      }
      if (seenTs.has(event.ts) || batchTs.has(event.ts)) return false;
      batchTs.add(event.ts);
      return true;
    })
    .sort((left, right) => compareSteeringTs(left.ts, right.ts));
  return { fresh, invalidTs };
}

export function steeringEventChunk(
  events: readonly TrackerIssueEvent[],
  start: number,
  maxBytes: number,
): { sourceEvents: TrackerIssueEvent[]; promptEvents: TrackerIssueEvent[] } {
  const candidates: TrackerIssueEvent[] = [];
  let bytes = 0;
  for (let index = start; index < events.length; index += 1) {
    const event = events[index]!;
    const eventBytes = trackerIssueEventsBytes([event]);
    if (candidates.length === 0 && eventBytes > maxBytes)
      return shortenedEventChunk(event, maxBytes);
    if (bytes + eventBytes > maxBytes) break;
    candidates.push(event);
    bytes += eventBytes;
  }
  if (candidates.length === 0) return { sourceEvents: [], promptEvents: [] };
  if (issueEventsPromptBytes(candidates) <= maxBytes) {
    return { sourceEvents: candidates, promptEvents: candidates };
  }
  if (issueEventsPromptBytes([candidates[0]!]) > maxBytes) {
    return shortenedEventChunk(candidates[0]!, maxBytes);
  }

  let lower = 1;
  let upper = candidates.length;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (issueEventsPromptBytes(candidates.slice(0, middle)) <= maxBytes) {
      lower = middle;
    } else {
      upper = middle - 1;
    }
  }
  const sourceEvents = candidates.slice(0, lower);
  return { sourceEvents, promptEvents: sourceEvents };
}

function shortenedEventChunk(
  event: TrackerIssueEvent,
  maxBytes: number,
): { sourceEvents: TrackerIssueEvent[]; promptEvents: TrackerIssueEvent[] } {
  const emptyEvent: TrackerIssueEvent = {
    ts: "",
    authorizedForSteering: true,
    ...(event.author === undefined ? {} : { author: "" }),
    text: "",
  };
  const contentBudget = Math.max(0, maxBytes - issueEventsPromptBytes([emptyEvent]));
  return {
    sourceEvents: [event],
    promptEvents: [shortenIssueEvent(event, contentBudget)],
  };
}

function shortenIssueEvent(event: TrackerIssueEvent, maxBytes: number): TrackerIssueEvent {
  const marker =
    "\n[message shortened for live delivery; the complete message remains on the issue]\n";
  const metadataBudget = Math.max(0, maxBytes - Buffer.byteLength(marker));
  const fieldBudget = Math.floor(metadataBudget / 3);
  const ts = shortenIssueEventField(event.ts, fieldBudget);
  const author =
    event.author === undefined ? undefined : shortenIssueEventField(event.author, fieldBudget);
  const metadataBytes =
    Buffer.byteLength(ts) + Buffer.byteLength(author ?? "") + Buffer.byteLength(marker);
  const availableTextBytes = Math.max(0, maxBytes - metadataBytes);
  const eventTextBytes = Buffer.byteLength(event.text);
  if (eventTextBytes <= availableTextBytes) {
    return {
      ts,
      authorizedForSteering: event.authorizedForSteering,
      ...(author === undefined ? {} : { author }),
      text: `${event.text}${marker}`,
    };
  }
  const textBytes = Math.min(eventTextBytes, availableTextBytes);
  const prefixBytes = Math.ceil(textBytes / 2);
  const suffixBytes = Math.floor(textBytes / 2);
  return {
    ts,
    authorizedForSteering: event.authorizedForSteering,
    ...(author === undefined ? {} : { author }),
    text: `${utf8Prefix(event.text, prefixBytes)}${marker}${utf8Suffix(event.text, suffixBytes)}`,
  };
}

function shortenIssueEventField(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  const marker = "[field shortened for live delivery]";
  const markerBytes = Buffer.byteLength(marker);
  if (markerBytes >= maxBytes) return utf8Prefix(marker, maxBytes);
  const contentBytes = maxBytes - markerBytes;
  return `${utf8Prefix(value, Math.ceil(contentBytes / 2))}${marker}${utf8Suffix(
    value,
    Math.floor(contentBytes / 2),
  )}`;
}

function utf8Prefix(value: string, maxBytes: number): string {
  const parts: string[] = [];
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    parts.push(character);
    bytes += characterBytes;
  }
  return parts.join("");
}

function utf8Suffix(value: string, maxBytes: number): string {
  const parts: string[] = [];
  let bytes = 0;
  for (let end = value.length; end > 0; ) {
    let start = end - 1;
    const trailing = value.charCodeAt(start);
    if (trailing >= 0xdc00 && trailing <= 0xdfff && start > 0) start -= 1;
    const character = value.slice(start, end);
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    parts.push(character);
    bytes += characterBytes;
    end = start;
  }
  return parts.reverse().join("");
}

export function maxSteeringTs(events: TrackerIssueEvent[], current: string): string {
  let max = current;
  for (const event of events) {
    if (!positiveDecimalOrderingKey(event.ts)) continue;
    if (compareSteeringTs(event.ts, max) > 0) max = event.ts;
  }
  return max;
}

export function validateIssueEventPage(
  page: TrackerIssueEventPage,
  maxEvents: number,
  maxBytes: number,
): void {
  if (page.events.some((event) => event.authorizedForSteering !== true)) {
    throw new Error("tracker issue event page contains an event not authorized for steering");
  }
  if (page.events.length > maxEvents) {
    throw new Error(
      `tracker issue event page exceeds event limit: ${page.events.length} > ${maxEvents}`,
    );
  }
  const pageBytes = trackerIssueEventsBytes(page.events);
  if (pageBytes > maxBytes) {
    throw new Error(`tracker issue event page exceeds byte limit: ${pageBytes} > ${maxBytes}`);
  }
  if (page.hasMore && page.events.length === 0) {
    throw new Error("tracker issue event page cannot report more events without making progress");
  }
}

function issueEventsPromptBytes(events: readonly TrackerIssueEvent[]): number {
  return Buffer.byteLength(issueEventsPrompt(events));
}

export function compareSteeringTs(left: string, right: string): number {
  const leftParts = decimalOrderingKey(left);
  const rightParts = decimalOrderingKey(right);
  if (!leftParts || !rightParts) {
    throw new Error(`invalid tracker issue event ordering key: ${!leftParts ? left : right}`);
  }
  if (leftParts.integer.length !== rightParts.integer.length) {
    return leftParts.integer.length - rightParts.integer.length;
  }
  if (leftParts.integer !== rightParts.integer) {
    return leftParts.integer < rightParts.integer ? -1 : 1;
  }
  const width = Math.max(leftParts.fraction.length, rightParts.fraction.length);
  const leftFraction = leftParts.fraction.padEnd(width, "0");
  const rightFraction = rightParts.fraction.padEnd(width, "0");
  if (leftFraction === rightFraction) return 0;
  return leftFraction < rightFraction ? -1 : 1;
}

function decimalOrderingKey(value: string): { integer: string; fraction: string } | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) return null;
  return {
    integer: match[1]!.replace(/^0+(?=\d)/, ""),
    fraction: (match[2] ?? "").replace(/0+$/, ""),
  };
}

export function positiveDecimalOrderingKey(
  value: string,
): { integer: string; fraction: string } | null {
  const key = decimalOrderingKey(value);
  if (!key || (key.integer === "0" && key.fraction === "")) return null;
  return key;
}
