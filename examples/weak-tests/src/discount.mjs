export function discountFor(total, isMember) {
  if (total >= 100 && isMember) return 20;
  if (total >= 100) return 10;
  if (total >= 50) return 5;
  return 0;
}

export function shippingFor(weightKg) {
  return weightKg * 40 + 30;
}
