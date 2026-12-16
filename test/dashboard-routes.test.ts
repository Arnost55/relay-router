import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { dashboard } from "../src/routes/dashboard";

describe("dashboard routes", () => {
  const app = new Hono();
  app.route("/", dashboard);

  test("serves the dashboard HTML at /", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    expect(body.length).toBeGreaterThan(0);
    expect(body.toLowerCase()).toContain("<!doctype html");
  });

  test("serves the favicon as SVG", async () => {
    const res = await app.request("/favicon.svg");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    expect(await res.text()).toContain("<svg");
  });

  test("serves a robots.txt that disallows everything", async () => {
    const res = await app.request("/robots.txt");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Disallow: /");
  });
});
