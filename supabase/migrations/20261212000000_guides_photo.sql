-- 嚮導的攝影能力：能不能幫忙拍、有哪些器材、會哪些（嚮導在嚮導專區「我的資料」填）
alter table public.guides
  add column if not exists photo_ok boolean,
  add column if not exists photo_gear text[] not null default '{}',
  add column if not exists photo_skills text[] not null default '{}',
  add column if not exists photo_note text;
