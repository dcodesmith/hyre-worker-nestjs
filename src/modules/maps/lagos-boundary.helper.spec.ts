import { describe, expect, it } from "vitest";
import { isWithinLagosStateBoundary } from "./lagos-boundary.helper";

describe("isWithinLagosStateBoundary", () => {
  it("accepts locations across the whole of Lagos State", () => {
    const lagosLocations = [
      { name: "Badagry", latitude: 6.415, longitude: 2.8813 },
      { name: "Festac", latitude: 6.4664, longitude: 3.2835 },
      { name: "MMIA / Ikeja", latitude: 6.5774, longitude: 3.3212 },
      { name: "Ikoyi", latitude: 6.4549, longitude: 3.4346 },
      { name: "Victoria Island", latitude: 6.4281, longitude: 3.4219 },
      { name: "Lekki", latitude: 6.4698, longitude: 3.5852 },
      { name: "Ajah", latitude: 6.467, longitude: 3.572 },
      { name: "Ikorodu", latitude: 6.6194, longitude: 3.5105 },
      { name: "Epe", latitude: 6.5841, longitude: 3.9834 },
      { name: "Ibonwon, Epe", latitude: 6.67179, longitude: 3.99622 },
      { name: "Lekki Free Zone", latitude: 6.44, longitude: 4.1 },
    ];

    for (const loc of lagosLocations) {
      expect(isWithinLagosStateBoundary(loc), loc.name).toBe(true);
    }
  });

  it("rejects neighboring Ogun State and out-of-state towns even inside the outer viewport", () => {
    const outsideLagos = [
      { name: "Idiroko, Ogun State", latitude: 6.6319, longitude: 2.7472 },
      { name: "Sango Ota, Ogun State", latitude: 6.708, longitude: 3.233 },
      { name: "Sagamu, Ogun State", latitude: 6.848, longitude: 3.646 },
      { name: "Ijebu-Ode, Ogun State", latitude: 6.82, longitude: 3.92 },
      { name: "Ibadan, Oyo State", latitude: 7.3775, longitude: 3.947 },
      { name: "Abuja", latitude: 9.0765, longitude: 7.3986 },
    ];

    for (const loc of outsideLagos) {
      expect(isWithinLagosStateBoundary(loc), loc.name).toBe(false);
    }
  });
});
