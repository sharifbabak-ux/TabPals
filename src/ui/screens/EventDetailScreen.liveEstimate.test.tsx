import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/data/db";
import { settlementGroupsRepository } from "@/data/repositories/settlementGroupsRepository";
import { eventMembersRepository, eventsRepository, personsRepository, vouchersRepository } from "@/data/repositories";
import type { OnlineRole } from "@/data/types";
import { EventDetailScreen } from "./EventDetailScreen";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  for (const table of db.tables) if (table.name !== "messageTemplates") await table.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function seed(roles: OnlineRole[] | null) {
  const ali = await personsRepository.create({ firstName: "علی", lastName: "رضایی" });
  const sara = await personsRepository.create({ firstName: "سارا", lastName: "احمدی" });
  const event = await eventsRepository.create({ title: "سفر شمال", treasurerPersonId: ali.id });
  await eventMembersRepository.addMembers(event.id, [ali.id, sara.id]);
  await vouchersRepository.createExpense({ eventId: event.id, expenseDate: "2026-01-01", description: "شام", totalAmount: 100, payers: [{ personId: ali.id, amount: 100 }], split: { mode: "equal_all" } });
  if (roles) await db.onlineLinks.put({ localEventId: event.id, serverEventId: event.id, memberId: sara.id, roles, deviceToken: "t", lastSeq: 1, status: "online", createdAt: "x" });
  return event;
}
async function show(eventId: string) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[`/events/${eventId}`]}>
        <Routes>
          <Route path="/events/:eventId" element={<EventDetailScreen />} />
        </Routes>
      </MemoryRouter>
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 300));
  });
}
const text = () => container.textContent ?? "";
async function until(cond: () => boolean) {
  for (let i = 0; i < 60 && !cond(); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
  }
}

describe("EventDetailScreen — LIVE-1 estimate gating", () => {
  it("open event shows the estimate with the engine's figures (50 / −50)", async () => {
    const event = await seed(null);
    await show(event.id);
    await until(() => container.querySelector('[data-testid="live-estimate"]') !== null);
    const section = container.querySelector('[data-testid="live-estimate"]')!;
    expect(section).not.toBeNull();
    expect(section.textContent).toContain("طلبکار");
    expect(section.textContent).toContain("بدهکار");
    expect(section.textContent).toContain("۵۰");
  });

  it("closed event is unchanged: no estimate", async () => {
    const event = await seed(null);
    await eventsRepository.close(event.id);
    await show(event.id);
    await until(() => text().includes("تراز افراد"));
    expect(container.querySelector('[data-testid="live-estimate"]')).toBeNull();
    expect(text()).not.toContain("برآورد وضعیت حساب");
    expect(text()).toContain("تراز افراد");
  });

  it("plain online member sees it read-only, with no actions", async () => {
    const event = await seed(["member"]);
    await show(event.id);
    await until(() => container.querySelector('[data-testid="live-estimate"]') !== null);
    const section = container.querySelector('[data-testid="live-estimate"]')!;
    expect(section).not.toBeNull();
    expect(section.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("EventDetailScreen — LIVE-2 old panels hidden while open", () => {
  async function addGroup(eventId: string) {
    const ms = await db.eventMembers.where("eventId").equals(eventId).toArray();
    const ids = ms.map((m) => m.personId);
    return settlementGroupsRepository.create({ eventId, name: "خانواده", memberIds: ids, representativeId: ids[0] });
  }

  it("open event: live card, no old balances/settlement panels", async () => {
    const event = await seed(null);
    await addGroup(event.id);
    await show(event.id);
    await until(() => container.querySelector('[data-testid="live-estimate"]') !== null);
    expect(container.querySelector('[data-testid="live-estimate"]')).not.toBeNull();
    expect(text()).not.toContain("تراز افراد");
    expect(container.querySelector(".balances-panel")).toBeNull();
    expect(container.querySelector(".eu-section[aria-label]:not([data-testid])")).toBeNull();
    expect(container.querySelector('[data-testid="eu-transfer"]')).toBeNull();
    // group management stays, and comes before the live card
    const sg = container.querySelector(".sg-section")!;
    const live = container.querySelector('[data-testid="live-estimate"]')!;
    expect(sg).not.toBeNull();
    expect(sg.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector('button[aria-label]')).not.toBeNull();
  });

  it("open event with invalid groups: SG-6 alert stays visible (once in the groups section)", async () => {
    const event = await seed(null);
    const g = await addGroup(event.id);
    await db.settlementGroups.update(g.id, { representativeId: "ghost" });
    await show(event.id);
    await until(() => container.querySelector('[data-testid="sg-invalid-alert"]') !== null);
    expect(container.querySelector('[data-testid="sg-invalid-alert"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="live-estimate"]')).not.toBeNull();
    expect(text()).not.toContain("تراز افراد");
  });

  it("closed event keeps the old panels and has no live card", async () => {
    const event = await seed(null);
    await addGroup(event.id);
    await eventsRepository.close(event.id);
    await show(event.id);
    await until(() => text().includes("تراز افراد"));
    expect(text()).toContain("تراز افراد");
    expect(container.querySelector('[data-testid="live-estimate"]')).toBeNull();
    expect(container.querySelector('[data-testid="eu-group"]')).not.toBeNull();
  });

  it("online member (read-only): live card only, group list read-only", async () => {
    const event = await seed(null);
    await addGroup(event.id);
    const sara = (await db.eventMembers.where("eventId").equals(event.id).toArray())[1].personId;
    await db.onlineLinks.put({ localEventId: event.id, serverEventId: event.id, memberId: sara, roles: ["member"], deviceToken: "t", lastSeq: 1, status: "online", createdAt: "x" });
    await show(event.id);
    await until(() => container.querySelector('[data-testid="live-estimate"]') !== null);
    expect(container.querySelector('[data-testid="live-estimate"]')).not.toBeNull();
    expect(text()).not.toContain("تراز افراد");
    expect(container.querySelector(".sg-section")).not.toBeNull();
  });
});
