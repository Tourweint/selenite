/**
 * grader 注册表：suite 的 case 只写 `grader` 名字，runner 通过 `getGrader` 取实现。
 * 未知名字抛错（在开跑前炸，不把打错的 grader 名当默认通过）。
 */

import { grade as exact } from "./exact.ts";
import { grade as regex } from "./regex.ts";
import { grade as rank } from "./rank.ts";
import { grade as keyword } from "./keyword.ts";
import { grade as absent } from "./absent.ts";
import type { GradeResult } from "./exact.ts";

export type GradeFn = (input: { expect: any; output: any }) => GradeResult;

const GRADERS: Record<string, GradeFn> = { absent, exact, regex, rank, keyword };

export function listGraders(): string[] {
  return Object.keys(GRADERS).sort();
}

export function getGrader(name: string): GradeFn {
  const grader = Object.prototype.hasOwnProperty.call(GRADERS, name) ? GRADERS[name] : undefined;
  if (!grader) {
    throw new Error(`unknown grader: "${name}" (available: ${listGraders().join(", ")})`);
  }
  return grader;
}

export type { GradeInput, GradeResult } from "./exact.ts";
