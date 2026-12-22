// @vitest-environment jsdom
import { expect, it } from "vitest";
import { calendarRows, countdown, detectOccasions, readCalendar } from "./anniversary-calendar";

const detect = (...lines: string[]) => detectOccasions(lines.map((content, id) => ({ id, content, status: "active", tier: "core" })));

it("recognizes explicit dates in historical multilingual memories without inventing years", () => {
  const rows = detect("我的生日是十二月。", "ユーザーの誕生日は2月29日。", "2020年12月24日是我们的纪念日。", "Our anniversary is March 6, 2021.", "2018-03-05 初次见面");
  expect(rows.map(row => row.day)).toEqual(["02-29", "2020-12-24", "2021-03-06", "2018-03-05"]);
  expect(rows.every(row => !row.review)).toBe(true);
  expect(countdown("02-29", "2026-02-28")).toEqual({elapsed:null,until:0});
  expect(countdown("2024-02-29", "2025-02-28")).toEqual({elapsed:365,until:0});
  expect(countdown("01-01","2026-12-31").until).toBe(1);
});

it("keeps ambiguous occasions pending and excludes invalid dates and routine events", () => {
  const found = detect("2024-02-30是生日", "昨天12月2日喝奶茶。", "5月4日好像是他的生日？", "2019年6月2日毕业", "生日是2020-01-01还是2020-01-02？");
  expect(found).toHaveLength(4);
  expect(found.every(item=>item.review)).toBe(true);
});

it("preserves old mod dates, manual additions and ignored events across scans per character", () => {
  localStorage.setItem("kokoro.companions.a", JSON.stringify({entries:{anniversaries:[{id:"old",day:"2024-08-01",text:"旧记录"}]}}));
  const calendar = readCalendar("a");
  expect(readCalendar("b").manual).toHaveLength(0);
  const detected = detect("生日是2月1日","生日是2月1日");
  expect(calendarRows(calendar, detected,"2025-02-01")).toHaveLength(2);
  calendar.hidden = [detected[0].id];
  expect(calendarRows(calendar, detected,"2025-02-01").map(item=>item.title)).toEqual(["旧记录"]);
});
