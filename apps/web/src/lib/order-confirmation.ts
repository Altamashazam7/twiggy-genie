const explicitOrderConfirmation =
  /^(?:(?:yes|yeah|yep|yup|sure|absolutely|haan|han|haanji|ji haan|bilkul)(?:[,.!\s]+(?:please|go ahead|do it|place it|place the order|place order|order it|order kardo|order kar do|kar do|kar dijiye)){0,2}|confirm(?:ed)?|please do|go ahead|place it|place the order|place order|order it|order kardo|order kar do|kar do|kar dijiye)[.!?]*$/i;

export function isExplicitOrderConfirmation(text: string): boolean {
  return explicitOrderConfirmation.test(text.trim());
}
