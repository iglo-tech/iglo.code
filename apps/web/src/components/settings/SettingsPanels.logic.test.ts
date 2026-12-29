import { describe, expect, it } from "vite-plus/test";
import {
  autoSettleDaysField,
  type AutoSettleDaysField,
  commitAutoSettleDaysField,
  commitUsageLimitGraceMinutesField,
  editAutoSettleDaysField,
  syncAutoSettleDaysField,
} from "./SettingsPanels.logic";

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});

describe("usage limit reset grace minutes field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("accepts 0 (immediate hide), custom minutes, and max bound", () => {
    expect(commitUsageLimitGraceMinutesField(type(autoSettleDaysField(60), "0")).submit).toBe(0);
    expect(commitUsageLimitGraceMinutesField(type(autoSettleDaysField(60), "120")).submit).toBe(
      120,
    );
    expect(commitUsageLimitGraceMinutesField(type(autoSettleDaysField(60), "43200")).submit).toBe(
      43_200,
    );
  });

  it.each(["-1", "43201", "1.5", ""])("restores the saved value for %j", (draft) => {
    const committed = commitUsageLimitGraceMinutesField(type(autoSettleDaysField(60), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("60");
  });
});
