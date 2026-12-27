declare module 'virtual:worker' {
  const source: string;
  export default source;
}
declare module '*.css';
declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void };
