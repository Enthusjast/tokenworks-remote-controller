/** 中和 Markdown 图片与能加载资源的 HTML 标签，包括代码片段和转义文本。 */
export declare function inertImages(source: string): string
/** 合并所有 push() 的结果与末尾一次 flush() 的结果，等同于整段中和。 */
export declare function createInertStream(): { push(chunk: string): string; flush(): string }
