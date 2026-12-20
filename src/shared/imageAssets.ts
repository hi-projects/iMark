/**
 * 粘贴图片的资产命名规则 —— 主进程(生成)与渲染层(识别引用)、主进程(复核)
 * 共用同一份,避免「写文件的地方」与「清文件的地方」对不上。
 *
 * `saveImageAsset` 只写 `image-YYYYMMDD-HHMMSS-xxxxxxxx.<ext>` 这种名字;自动
 * 清理也只认它:`.assets/` 里可能有用户自己放的文件,不能因为正文里恰好没有
 * 同名引用就被回收。
 */

/**
 * 格式表与 `main/files.ts` 的 `IMAGE_EXT` 保持一致 —— 那里决定扩展名,
 * 这里决定哪些名字算「本应用生成的资产」。加格式时两处一起改。
 */
const ASSET_NAME = String.raw`image-\d{8}-\d{6}-[0-9a-f]{8}\.(?:png|jpg|gif|webp|bmp)`

/** 校验一个**文件名**(不含目录)是否是本应用生成的图片资产 */
export function isManagedImageName(name: string): boolean {
  return new RegExp(`^${ASSET_NAME}$`).test(name)
}

/**
 * 从文档内容里取出指向 `.assets/` 的受管图片文件名。
 *
 * 按文件名而不是完整 Markdown 语法来扫:文件名自带 8 位随机后缀,足以唯一定位;
 * 这样引用式图片、HTML `<img>` 等写法也能一并覆盖。返回集合用于比较保存前后
 * 的差异。
 */
export function managedImageRefs(text: string): Set<string> {
  // `\bassets` 挡住 `xassets/` 这类前缀,同时兼容旧笔记里的 `assets/`;
  // 目录分隔符两种都认(正文里统一写 `/`,但用户手改时可能留下 `\`)
  const re = new RegExp(String.raw`\bassets[\\/](${ASSET_NAME})\b`, 'g')
  const refs = new Set<string>()
  for (const match of text.matchAll(re)) {
    if (match[1]) refs.add(match[1])
  }
  return refs
}

/** 文档里一处资产引用的命中位置(行 / 列都从 1 开始) */
export interface AssetReferenceHit {
  name: string
  line: number
  column: number
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 在文档正文里找出所有指向给定资产文件名的引用位置。
 *
 * 按**裸文件名**扫描而不是解析 Markdown 语法:引用式图片、HTML `<img>`、
 * 路径里的 `./`、`../.assets/` 写法都能覆盖。两侧用 Unicode 字母/数字/文件名
 * 字符做边界,避免 `a.png` 误命中 `data.png` 或 `a.png.bak` 的一部分。
 */
export function findAssetReferences(text: string, names: string[]): AssetReferenceHit[] {
  const unique = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length)
  if (!text || unique.length === 0) return []
  const pattern = new RegExp(
    String.raw`(?<![\p{L}\p{N}_.-])(?:${unique.map(escapeRegExp).join('|')})(?![\p{L}\p{N}_.-])`,
    'gu'
  )
  const hits: AssetReferenceHit[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? ''
    for (const match of lineText.matchAll(pattern)) {
      hits.push({ name: match[0], line: i + 1, column: (match.index ?? 0) + 1 })
    }
  }
  return hits
}
