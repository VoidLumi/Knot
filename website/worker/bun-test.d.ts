// 最小 ambient 声明:仓库没有安装 @types/bun,这里只声明测试文件用到的
// bun:test API,让 `vp lint` 的类型检查能通过;运行时仍由 `bun test` 提供。
declare module "bun:test" {
  type TestFn = () => void | Promise<void>;
  export function describe(name: string, fn: TestFn): void;
  export function test(name: string, fn: TestFn): void;
  export function beforeEach(fn: TestFn): void;
  export function afterEach(fn: TestFn): void;
  export function expect<T>(actual: T): {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toHaveLength(expected: number): void;
    toBeNull(): void;
    toBeGreaterThan(expected: number): void;
  };
}
