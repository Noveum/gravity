import { specTypeSchemas } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Principal } from "../packages/core/policy";
import { createLocalDatabase } from "../packages/database/client";
import * as s from "../packages/database/schema";
import { demoId, demoUser, seedDemo } from "../packages/database/seed";
import { createMcpHarness, parseSpec } from "./support/mcp-harness";

let local: Awaited<ReturnType<typeof createLocalDatabase>>;
const reader: Principal = {
  userId: demoUser,
  source: "mcp",
  organizationId: demoId(1),
  readOnly: true,
};
const { rpc } = createMcpHarness(() => local.db, demoId(1), reader);
const syntheticPeople = 300;
const longNotes = "Fictional imported meeting notes. ".repeat(120);

beforeAll(async () => {
  local = await createLocalDatabase();
  await seedDemo(local.db);
  const people = await local.db
    .insert(s.people)
    .values(
      Array.from({ length: syntheticPeople }, (_, i) => ({
        organizationId: demoId(1),
        name: `Synthetic Contact ${String(i).padStart(3, "0")}`,
        title: "Engineer",
        email: `synthetic${i}@example.test`,
      })),
    )
    .returning({ id: s.people.id });
  await local.db.insert(s.relationships).values(
    people.map((person) => ({
      organizationId: demoId(1),
      productId: demoId(10),
      personId: person.id,
      ownerId: demoUser,
      context: longNotes,
    })),
  );
});
afterAll(async () => {
  await local.client.close();
});

async function search(args: Record<string, unknown>, principal = reader) {
  const envelope = await rpc(
    "tools/call",
    { name: "search_records", arguments: args },
    principal,
  );
  if ("error" in envelope) throw new Error(envelope.error.message);
  const result = parseSpec(specTypeSchemas.CallToolResult, envelope.result);
  const content = result.content?.[0];
  if (content?.type !== "text") throw new Error("Expected text tool output");
  if (result.isError) return { error: content.text, body: undefined, bytes: 0 };
  return {
    error: undefined,
    body: JSON.parse(content.text),
    bytes: JSON.stringify(envelope).length,
  };
}

test("search_records returns only the matches and their relationships, however large the workspace", async () => {
  const { error, body, bytes } = await search({ query: "mira" });
  expect(error).toBeUndefined();
  expect(body.people.map((person: { name: string }) => person.name)).toEqual([
    "Mira Chen",
  ]);
  expect(
    body.relationships.map((relationship: { id: string }) => relationship.id),
  ).toEqual([demoId(300), demoId(306)]);
  expect(body.relationships[0]).not.toHaveProperty("mergeHistory");
  expect(body.relationships[0]).toHaveProperty("contextFields");
  expect(body.total).toEqual({ people: 1, companies: 0 });
  // The workspace holds ~1.2 MB of relationship notes; one match must not carry them.
  expect(bytes).toBeLessThan(20_000);
});

test("search_records bounds broad queries and reports how many matched", async () => {
  const { body } = await search({ query: "synthetic contact", limit: 5 });
  expect(body.people.map((person: { name: string }) => person.name)).toEqual([
    "Synthetic Contact 000",
    "Synthetic Contact 001",
    "Synthetic Contact 002",
    "Synthetic Contact 003",
    "Synthetic Contact 004",
  ]);
  expect(body.total.people).toBe(syntheticPeople);
  const returned = new Set(
    body.people.map((person: { id: string }) => person.id),
  );
  expect(body.relationships).toHaveLength(5);
  expect(
    body.relationships.every((relationship: { personId: string }) =>
      returned.has(relationship.personId),
    ),
  ).toBe(true);
  expect((await search({ query: "synthetic" })).body.people).toHaveLength(25);
});

test("search_records matches companies by domain and keeps organization and product grants", async () => {
  const company = await search({ query: "harbor-analytics.example" });
  expect(company.body.companies.map((row: { id: string }) => row.id)).toEqual([
    demoId(101),
  ]);
  const otherOrganization = await search({ query: "rowan" });
  expect(otherOrganization.body.people).toEqual([]);
  expect(otherOrganization.body.relationships).toEqual([]);
  const scoped = await search(
    { query: "mira" },
    { ...reader, productIds: [demoId(10)] },
  );
  expect(
    scoped.body.relationships.map(
      (relationship: { id: string }) => relationship.id,
    ),
  ).toEqual([demoId(300)]);
  const filtered = await search({ query: "mira", productId: demoId(11) });
  expect(
    filtered.body.relationships.map(
      (relationship: { id: string }) => relationship.id,
    ),
  ).toEqual([demoId(306)]);
});

test("search_records rejects a blank query instead of listing everyone", async () => {
  const { error } = await search({ query: "   " });
  expect(error).toContain("query");
});
