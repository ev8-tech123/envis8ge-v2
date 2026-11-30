import type { MetadataRoute } from "next";

import { siteConfig } from "@/config/site";

import { articles } from "./blog/_data/articles";
import { projects } from "./portfolio/_data/projects";

export default function sitemap(): MetadataRoute.Sitemap {
  const pages = ["", "/portfolio", "/blog", "/contact-us"].map((path) => ({
    url: `${siteConfig.url}${path}`,
  }));

  const articlePages = articles.map((article) => ({
    url: `${siteConfig.url}/blog/${article.slug}`,
  }));

  const projectPages = projects
    .filter((project) => project.hasRealContent)
    .map((project) => ({
      url: `${siteConfig.url}/portfolio/${project.slug}`,
    }));

  return [...pages, ...articlePages, ...projectPages];
}
