import { Email } from "./Email.js";

export class Credentials {
  public email: string;
  public password: string;

  // An address typed in capitals opens the same account (EV-146, AUTH-04)
  public constructor(email: string, password: string) {
    this.email = Email.clean(email);
    this.password = password;
  }
}
