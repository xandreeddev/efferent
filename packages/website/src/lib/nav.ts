/**
 * Single source of truth for navigation.
 * Every internal link in .astro components goes through `href()` so it gets the
 * project-page base (`/efferent`) — markdown links are handled by a rehype plugin.
 */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")
const FILE_EXT = /\.(?:png|svg|xml|txt|ico|js|mjs|css|json|webp|jpe?g|gif|woff2?|ttf|pdf|gz)$/i

export const href = (path: string): string => {
  if (/^(https?:|mailto:|#|\/\/)/.test(path)) return path
  const match = /^([^?#]*)(.*)$/.exec(path.startsWith("/") ? path : "/" + path)
  const rawPath = match ? match[1]! : "/"
  const suffix = match ? match[2]! : ""
  const normalized = rawPath.endsWith("/") || FILE_EXT.test(rawPath) ? rawPath : rawPath + "/"
  return BASE + normalized + suffix
}

export const GITHUB = "https://github.com/xandreeddev/efferent"
export const BLOG = "https://xandreed.dev"

export const topNav = [
  { label: "Architecture", href: "/architecture" },
  { label: "Learn", href: "/learn" },
  { label: "Docs", href: "/docs/getting-started" },
  { label: "Review", href: "/review" },
  { label: "Ecosystem", href: "/#ecosystem" },
  { label: "Blog", href: BLOG },
]

/** The pages that explain the pull request reviewer, `@xandreed/review`, in reading order: drives its sidebar and pager. */
export const reviewNav: DocItem[] = [
  { slug: "", label: "Overview" },
  { slug: "pipeline", label: "The pipeline" },
  { slug: "loop", label: "The loop inside a turn" },
  { slug: "plugins", label: "Core and plugins" },
  { slug: "safety", label: "Safety" },
  { slug: "planned", label: "Planned" },
]

/** A review page's path: `/review` for the overview, `/review/<slug>` for the others. */
export const reviewHref = (slug: string): string => href(slug === "" ? "/review" : `/review/${slug}`)

export interface DocItem {
  slug: string
  label: string
}
export interface DocGroup {
  group: string
  items: DocItem[]
}

export const docsNav: DocGroup[] = [
  {
    group: "Start here",
    items: [
      { slug: "getting-started", label: "Getting started" },
      { slug: "concepts/functional-design", label: "Functional design, from scratch" },
      { slug: "concepts/philosophy", label: "Philosophy & extensibility" },
      { slug: "concepts/lessons", label: "Lessons learned" },
      { slug: "guide", label: "The guide" },
      { slug: "decisions", label: "The decisions" },
    ],
  },
  {
    group: "Building an Agent SDK",
    items: [
      { slug: "concepts/sdk-tutorial", label: "Tutorial: Enterprise Agent SDK" },
      { slug: "concepts/sdk-interfaces", label: "Core interfaces reference" },
    ],
  },
  {
    group: "Concepts",
    items: [
      { slug: "concepts/production-host", label: "Production multi-tenant host" },
      { slug: "concepts/foundry", label: "Foundry — the factory" },
      { slug: "concepts/evals", label: "Evals — calibrations and journeys" },
    ],
  },
  {
    group: "Upgrading",
    items: [{ slug: "no-longer-published", label: "Packages no longer published" }],
  },
]

/** Flat, ordered list of doc slugs — drives prev/next. */
export const docsOrder: DocItem[] = docsNav.flatMap((g) => g.items)
