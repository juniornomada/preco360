// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import ProductVisual from "@/components/ProductVisual";

describe("ProductVisual category and emoji rendering", () => {
  it("renders mapped emojis instead of falling back to generic basket", () => {
    const nescau = render(
      <ProductVisual name="Achocolatado em Pó Nescau 2,01kg" />,
    );
    expect(nescau.container.textContent).toContain("🍫");

    const coffee = render(<ProductVisual name="Café em Pó Pilão 500g" />);
    expect(coffee.container.textContent).toContain("☕");

    const panettone = render(<ProductVisual name="Chocottone Recheado Bauducco 400g" />);
    expect(panettone.container.textContent).toContain("🍰");
  });

  it("prioritizes specific visual rules over broad fallback icons", () => {
    const bleach = render(<ProductVisual name="Água Sanitária Qboa Frasco 1L" />);
    expect(bleach.container.textContent).toContain("🧼");

    const beer = render(<ProductVisual name="Cerveja Amstel Sleek 350ml" />);
    expect(beer.container.textContent).toContain("🍺");

    const milk = render(<ProductVisual name="Leite Integral 1L" />);
    expect(milk.container.querySelector("svg")).not.toBeNull();
    expect(milk.container.textContent).toBe("");
  });
});
