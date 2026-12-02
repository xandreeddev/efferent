/**
 * Single source of truth for navigation.
 * Every internal link in .astro components goes through `href()` so it gets the
 * project-page base (`/efferent`) — markdown links are handled by a rehype plugin.
 */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

export const href = (path: string): string => {
  if (/^(https?:|mailto:|#|\/\/)/.test(path)) return path
  return BASE + (path.startsWith("/") ? path : "/" + path)
}

export const GITHUB = "https://github.com/xandreeddev/efferent"

export const topNav = [
  { label: "Learn", href: "/learn" },
  { label: "Docs", href: "/docs/getting-started" },
  { label: "Review", href: "/review" },
  { label: "Ecosystem", href: "/#ecosystem" },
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
      { slug: "concepts/philosophy", label: "Philosophy & extensibility" },
      { slug: "concepts/lessons", label: "Lessons learned" },
      { slug: "guide", label: "The guide" },
      { slug: "decisions", label: "The decisions" },
    ],
  },
  {
    group: "Concepts",
    items: [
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
