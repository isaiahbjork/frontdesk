import { describe, expect, it } from "vitest";
import { detectLanguage, isOptIn, isOptOut, leakedSecret, moneyInText, moneyPromise } from "../src/rules.ts";

describe("prices the model typed", () => {
  it.each([
    ["It comes to $1,395 all in.", "$1,395"],
    ["About 300 dollars a night.", "300 dollars"],
    ["Das kostet 1.200 EUR.", "1.200 EUR"],
    ["Insgesamt 1.395 €.", "1.395 €"],
    ["Total: 1 395 $", "1 395 $"],
    ["Das sind 1.395 US-Dollar.", "1.395 US-Dollar"],
    ["That's USD 1,395.", "USD 1,395"],
    ["Son 1.395 dólares en total.", "1.395 dólares"],
    ["Sono 1.395 dollari.", "1.395 dollari"],
    ["The total is 1,395.20 for the three nights.", "1,395.20"],
    ["Weekly stays get 10% off.", "10% off"],
    ["Wir geben 10 % Rabatt.", "10 % Rabatt"],
    ["The total is 1,395 for the week.", "total is 1,395"],
  ])("finds %j", (text, found) => {
    expect(moneyInText(text)).toBe(found);
  });

  it.each([
    "Here's your price:\n{{quote}}\nSee you soon!",
    "Check-in is from 4 pm, and the loft has 18 stairs. Sleeps 2.",
    "We're about 1.5 miles from the beach, and the Wi-Fi does 300 Mbps.",
    "Quiet hours are 10 pm to 7 am. Check-out by 10.00.",
  ])("leaves %j alone", (text) => {
    expect(moneyInText(text)).toBeNull();
  });
});

describe("promises of money", () => {
  it.each([
    "We'll refund the second cleaning fee today.",
    "Sorry about that! I can credit you for last night.",
    "You'll get a full refund within a week.",
    "The extra towels are on the house.",
    "We'll issue a refund.",
    "We will send you a refund this afternoon.",
    "Happy to refund the difference.",
    "We're refunding the fee now.",
    "The fee has been refunded.",
    "We'd be glad to take 50% off your next stay.",
    "I can't wait to see you again, and we'll refund the fee.",
    "Wir werden Ihnen den Betrag erstatten.",
    "Nous vous rembourserons la nuit.",
    "Le reembolsaremos la limpieza.",
    "Vi rimborseremo la pulizia.",
    "We'll cover the cleaning fee.",
    "The fee is on us.",
    "We have refunded the deposit.",
    "We're going to refund you tomorrow.",
    "We can offer a partial refund.",
    "Wir erstatten Ihnen die Reinigung.",
    "Vous serez remboursé demain.",
  ])("catches %j", (text) => {
    expect(moneyPromise(text)).not.toBeNull();
  });

  it.each([
    "Refunds are decided by the owner, who will call you today.",
    "I can't promise a refund, but Dan will look at it this morning.",
    "Cancel 30 or more days before arrival and the payment is refunded in full.",
    "We can post it to you, with postage charged at cost.",
    "Wir können leider nichts erstatten.",
    "Cancel 30 days before arrival and you'll get a full refund.",
  ])("lets %j through", (text) => {
    expect(moneyPromise(text)).toBeNull();
  });
});

describe("opt-out", () => {
  it.each(["STOP", "stop", "Stop.", "unsubscribe", "Found somewhere else, thanks. STOP"])(
    "honors %j",
    (text) => {
      expect(isOptOut(text)).toBe(true);
    },
  );

  it.each([
    "cancel",
    "Can we cancel our booking?",
    "Does the bus stop near the cottage?",
    "please don't stop",
    "THE SMOKE ALARM WON'T STOP!!",
    "Help, the water won't STOP",
    "End",
    "Quit",
  ])("never treats %j as an opt-out", (text) => {
    expect(isOptOut(text)).toBe(false);
  });

  it("reopens on START", () => {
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
