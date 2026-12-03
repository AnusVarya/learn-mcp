import { describe, expect, it } from "vitest";
import { connect } from "./helpers";

const sample = {
  account: "Lahore Traders",
  kind: "meeting",
  title: "Agreed a trial order",
  body: "Met Sana. They will place a trial order of 20 cartons next week.",
};

describe("notes as resources", () => {
  it("advertises the note://{id} template", async () => {
    const client = await connect();
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates).toContainEqual(
      expect.objectContaining({ uriTemplate: "note://{id}", mimeType: "text/markdown" }),
    );
    await client.close();
  });

  it("lists a saved note and reads its text by URI", async () => {
    const client = await connect();
    const created = await client.callTool({ name: "create_note", arguments: sample });
    const { id } = created.structuredContent as { id: string };
    const uri = `note://${id}`;

    const { resources } = await client.listResources();
    expect(resources).toContainEqual(
      expect.objectContaining({ uri, title: `${sample.account}: ${sample.title}`, mimeType: "text/markdown" }),
    );

    const { contents } = await client.readResource({ uri });
    expect(contents).toHaveLength(1);
    const [content] = contents;
    expect(content).toMatchObject({ uri, mimeType: "text/markdown" });
    const text = (content as { text: string }).text;
    expect(text).toContain(`# ${sample.title}`);
    expect(text).toContain(`Account: ${sample.account}`);
    expect(text).toContain(sample.body);
    await client.close();
  });

  it("answers -32602 for a note that doesn't exist, and for a malformed ID", async () => {
    const client = await connect();
    await expect(client.readResource({ uri: "note://ffffffffffffffff" })).rejects.toMatchObject({ code: -32602 });
    await expect(client.readResource({ uri: "note://not-an-id" })).rejects.toMatchObject({ code: -32602 });
    await client.close();
  });

  it("stops listing and reading a deleted note", async () => {
    const client = await connect();
    const created = await client.callTool({ name: "create_note", arguments: sample });
    const { id } = created.structuredContent as { id: string };
    const uri = `note://${id}`;

    await client.callTool({ name: "delete_note", arguments: { id } });
    const { resources } = await client.listResources();
    expect(resources.map((resource) => resource.uri)).not.toContain(uri);
    await expect(client.readResource({ uri })).rejects.toMatchObject({ code: -32602 });
    await client.close();
  });
});

describe("resource list-changed notifications", () => {
  it("advertises listChanged and acknowledges a subscriptions/listen stream for it", async () => {
    const client = await connect();
    expect(client.getServerCapabilities()?.resources?.listChanged).toBe(true);

    const subscription = await client.listen({ resourcesListChanged: true });
    expect(subscription.honoredFilter).toMatchObject({ resourcesListChanged: true });
    await subscription.close();
    await client.close();
  });

  // Why this test doesn't create a note and wait for the notification: in a
  // plain Worker, a listen stream belongs to the request that opened it, and
  // workerd refuses to let any other request write to it ("Cannot perform I/O
  // on behalf of a different request"). create_note is always a different
  // request, so its notification can't be written into another request's
  // stream. Delivering it needs one place that owns every listener's stream:
  // a Durable Object, in step 11.
});
