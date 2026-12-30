import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/** 浏览器本地时区的 YYYY-MM-DD。预测到期/归档判断必须用它——UTC 日期（toISOString）
 * 与服务端 meterToday（Australia/Melbourne）和读者口中的"今天"都会差出一天。
 * 可传基准时间（到期倒计时「给定时刻的本地日」等同口径消费，如 predictions-ui 的 now 参数）。 */
export function todayLocal(d: Date = new Date()): string {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}
