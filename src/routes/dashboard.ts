import { Hono } from "hono";

const htmlPath = new URL("../dashboard.html", import.meta.url);
const html = await Bun.file(htmlPath).text();

const favicon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0b0b0d"/><path d="M9 22V10h6.5a4 4 0 0 1 0 8H13l5 4" fill="none" stroke="#f2f2f3" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export const dashboard = new Hono();

dashboard.get("/", (c) => c.html(html));

dashboard.get("/favicon.svg", (c) => {
  c.header("content-type", "image/svg+xml");
  c.header("cache-control", "public, max-age=86400");
  return c.body(favicon);
});

dashboard.get("/robots.txt", (c) => c.text("User-agent: *\nDisallow: /\n"));
