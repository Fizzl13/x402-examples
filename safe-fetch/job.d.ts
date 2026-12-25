import type { SafeFetchOptions, SafePayError } from "./index.js";

/** Where a job is kept. `swap` writes `next` only when the value still is `old` (null: there is none), in one go. */
export interface JobStore {
  get(key: string): Promise<string | null>;
  swap(key: string, old: string | null, next: string): Promise<boolean>;
}
/** In memory: for one process, and gone with it. */
export function memoryStore(): JobStore;
/** In a folder on this computer, readable by its owner only (not on Windows). Several processes may share it. The disk must know hard links. */
export function fileStore(dir: string): JobStore;

/** maxTotalUsd is the job's own; a job has no maxPerSellerUsd. */
export interface JobOptions extends Omit<SafeFetchOptions, "maxTotalUsd" | "maxPerSellerUsd"> {
  /** Names the job: the same id with the same store is the same job. At most 200 characters. */
  id: string;
  /** The most the job may cost over all its runs, in US dollars: the sellers and the checks together. */
  maxTotalUsd: number | string;
  /** Default: in memory. */
  store?: JobStore;
  /** Goes into the payment ids, at least 16 characters: with the same one they stay the same when the store is lost. Default: a random one, kept in the store. */
  secret?: string;
  /** How long a step waits for a seller that says its answer isn't ready yet. Default 60000. */
  waitMs?: number;
  /** Waits that many milliseconds (for tests). */
  wait?: (ms: number) => Promise<void>;
}

export interface JobReport {
  id: string;
  maxTotalUsd: number;
  /** What the job cost at most so far: a payment whose end isn't known is counted, and what is kept free to check its answer. */
  spentUsd: number;
  leftUsd: number;
  /** The part of spentUsd that went to the checks. */
  checksUsd: number;
  steps: Record<string, {
    /** done: bought, or free. open: a payment was made and there is no answer yet. started: nothing was paid yet. */
    state: "done" | "open" | "started";
    usd: number;
    /** The id the seller knows the purchase by, when it takes payment ids. */
    paymentId: string | null;
  }>;
}

export interface Job {
  id: string;
  /**
   * Buys this step, or gives the answer it brought before. The request (method, URL and body) belongs to the step's name.
   * maxUsd: the most one payment for this step may be. again: when an earlier payment still brings no answer, pay anew, at
   * most once per call. A step that is done is never bought again.
   */
  step(
    name: string,
    url: string | URL,
    init?: Omit<RequestInit, "body"> & { body?: string | URLSearchParams | ArrayBuffer | ArrayBufferView | null },
    how?: { maxUsd?: number | string; again?: boolean },
  ): Promise<Response>;
  report(): Promise<JobReport>;
}

/** What a step stops with, next to the codes of safeFetch itself. */
export interface JobError extends SafePayError {
  code: SafePayError["code"];
  step: string;
  /** With code "step_open": when to call the step again. */
  retryAfterMs?: number;
  /**
   * What the seller sent, when there is something. With "answer_injection" it is the answer that was held back. When the
   * check of a paid answer couldn't be paid ("over_total_budget") it is that answer, not checked yet: call the step again.
   */
  response?: Response;
}

export function createJob(options: JobOptions): Job;
