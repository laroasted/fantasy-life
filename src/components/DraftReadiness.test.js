import { readinessOf } from "./DraftReadiness";

it.each([
  [{ onEmailList: true, claim: "auto", emailMatches: true, devices: 1 }, "Ready"],
  [{ onEmailList: true, claim: "auto", emailMatches: true, devices: 0 }, "Can draft, but turn alerts are off"],
  [{ onEmailList: false, claim: null, devices: 0 }, "Email isn't on the member list"],
  [{ onEmailList: true, claim: null, devices: 0 }, "Hasn't signed in yet"],
  [{ onEmailList: true, claim: "manual", emailMatches: false, devices: 1 }, "Signed in with a different Google account than the one on the list"],
  [{ onEmailList: true, claim: "unchecked", emailMatches: true, devices: 1 }, "Needs to open the app once"],
  [{ onEmailList: true, claim: "manual", emailMatches: true, devices: 1 }, "Right account, but not verified yet"],
])("%j reads %s", (r, text) => expect(readinessOf(r).text).toBe(text));
