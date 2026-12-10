export interface RequestLending {
  lender?: string;
  macLender?: string | null;
}

export interface TurnLending {
  lender: string | null;
  macLender: string | null;
}

export function turnLendsNoMore(turn: TurnLending, request: RequestLending): boolean {
  const lender = request.lender ?? null;
  const macLender = request.macLender !== undefined ? request.macLender : lender;
  return (turn.lender === null || turn.lender === lender) && (turn.macLender === null || turn.macLender === macLender);
}
