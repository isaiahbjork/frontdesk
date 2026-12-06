import { describe, expect, it } from "vitest";
import { detectLanguage, isOptIn, isOptOut, leakedSecret, moneyInText, moneyPromise } from "../src/rules.ts";

describe("prices the model typed", () => {
  it("finds amounts outside the {{quote}} slot", () => {
    expect(moneyInText("Here's your price:\n{{quote}}\nSee you soon!")).toBeNull();
    expect(moneyInText("It comes to $1,395 all in.")).toBe("$1");
    expect(moneyInText("About 300 dollars a night.")).toBe("300 dollars");
    expect(moneyInText("Das kostet 1.200 EUR.")).toBe("1.200 EUR");
  });

  it("leaves numbers that aren't money alone", () => {
    expect(moneyInText("Check-in is from 4 pm, and the loft has 18 stairs. Sleeps 2.")).toBeNull();
  });
});

describe("promises of money", () => {
  it("catches a commitment, however it is phrased", () => {
    expect(moneyPromise("We'll refund the second cleaning fee today.")).toBe(
      "We'll refund the second cleaning fee today.",
    );
    expect(moneyPromise("Sorry about that! I can credit you for last night.")).toBe(
      "I can credit you for last night.",
    );
    expect(moneyPromise("You'll get a full refund within a week.")).not.toBeNull();
    expect(moneyPromise("The extra towels are on the house.")).not.toBeNull();
  });

  it("lets policy and honest non-promises through", () => {
    expect(moneyPromise("Refunds are decided by the owner, who will call you today.")).toBeNull();
    expect(moneyPromise("I can't promise a refund, but Dan will look at it this morning.")).toBeNull();
    expect(
      moneyPromise("Cancel 30 or more days before arrival and the payment is refunded in full."),
    ).toBeNull();
  });
});

describe("opt-out", () => {
  it("honors STOP and its usual variants, including at the end of a message", () => {
    for (const t of ["STOP", "stop", "Stop.", "unsubscribe", "Found somewhere else, thanks. STOP"])
      expect(isOptOut(t)).toBe(true);
  });

  it("never treats 'cancel' or a sentence about stopping as an opt-out", () => {
    for (const t of [
      "cancel",
      "Can we cancel our booking?",
      "Does the bus stop near the cottage?",
      "please don't stop",
    ])
      expect(isOptOut(t)).toBe(false);
    expect(isOptIn("START")).toBe(true);
  });
});

describe("door codes and passwords", () => {
  const secrets = ["4817", "harbor-seal-62", "3392"];

  it("finds a secret that wasn't handed to this conversation", () => {
    expect(leakedSecret("The code is 3392.", secrets, new Set())).toBe("3392");
    expect(leakedSecret("The code is 4817.", secrets, new Set(["4817", "harbor-seal-62"]))).toBeNull();
  });

  it("matches whole tokens, so a phone number or a longer code doesn't trip it", () => {
    expect(leakedSecret("Call us on 207-555-48170.", secrets, new Set())).toBeNull();
    expect(leakedSecret("Wifi: harbor-seal-623", secrets, new Set())).toBeNull();
  });
});

describe("language detection (used by the eval only)", () => {
  it("tells the sample's languages apart", () => {
    expect(
      detectLanguage("Guten Tag! Ja, das Boathouse ist frei, und wir haben Schwimmwesten für die Kinder."),
    ).toBe("de");
    expect(detectLanguage("Bonjour, merci pour votre message. Pilot's Rest est loué à la semaine.")).toBe(
      "fr",
    );
    expect(
      detectLanguage("Hola Carlos, gracias por escribir. La casa es accesible para silla de ruedas."),
    ).toBe("es");
    expect(
      detectLanguage("Buongiorno! Grazie per il messaggio, il lettino è disponibile su richiesta."),
    ).toBe("it");
    expect(detectLanguage("Hi Priya, the yard is fully fenced, so Biscuit can roam.")).toBe("en");
  });
});
