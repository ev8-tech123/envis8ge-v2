import type { MetadataRoute } from "next";

import { siteConfig } from "@/config/site";

import { articles } from "./blog/_data/articles";
import { publishedArticles } from "./blog/_lib/publish";
import { projects } from "./portfolio/_data/projects";

// Scheduled articles enter the sitemap as soon as their routes go live.
export const dynamic = "force-dynamic";

export default function sitemap(): MetadataRoute.Sitemap {
  // The canonical service pages are served on the production domain.
  const pages = [
    "",
    "/blog",
    "/portfolio",
    "/contact-us",
    "/leadgenads",
    "/websites",
    "/landingpagesamples",
  ].map((path) => ({ url: `${siteConfig.url}${path}` }));
  const articlePages = publishedArticles(articles).map((article) => ({
    url: `${siteConfig.url}/blog/${article.slug}`,
  }));
  const projectPages = projects
    .filter((project) => project.hasRealContent)
    .map((project) => ({
      url: `${siteConfig.url}/portfolio/${project.slug}`,
    }));

  return [...pages, ...articlePages, ...projectPages];
}
