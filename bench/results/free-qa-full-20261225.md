# Free full-haystack QA 500

- runId: 8244b446-3871-4f91-8787-5d67c253965a
- gateway/model: http://localhost:3425/v1 / group/free
- rows: 500/500 (answer ok 485, judge ok 462)
- exact: 48 (0.096)
- case-normalized: 89 (0.178)
- gold-contained: 180 (0.36)
- judge CORRECT: 244/462 (0.5281 of rated; 0.488 of all)
- mean latency ms: answer 16820.06, judge 3087.35, total 19996.25
- prompt/completion tokens (answer): 53716096 / 310681
- errors: [{"question_id":"3b6f954b","answer_error":null,"judge_error":"socket hang up"},{"question_id":"726462e0","answer_error":"socket hang up","judge_error":"answer_failed"},{"question_id":"94f70d80","answer_error":"socket hang up","judge_error":"answer_failed"},{"question_id":"66f24dbb","answer_error":"socket hang up","judge_error":"answer_failed"},{"question_id":"ad7109d1","answer_error":"socket hang up","judge_error":"answer_failed"},{"question_id":"af8d2e46","answer_error":"socket hang up","judge_error":"answer_failed"},{"question_id":"dccbc061","answer_error":"","judge_error":"answer_failed"},{"question_id":"c8c3f81d","answer_error":"","judge_error":"answer_failed"},{"question_id":"8ebdbe50","answer_error":"","judge_error":"answer_failed"},{"question_id":"6b168ec8","answer_error":"read ECONNRESET","judge_error":"answer_failed"}]
