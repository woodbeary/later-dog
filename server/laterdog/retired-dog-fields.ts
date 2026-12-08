const RETIRED_DOG_FIELDS = ["mascotExpression"] as const;

export function dropRetiredDogFields(dog: object): void {
  for (const field of RETIRED_DOG_FIELDS) Reflect.deleteProperty(dog, field);
}
