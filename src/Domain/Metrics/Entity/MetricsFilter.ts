export class MetricsFilter {
  private id: string;
  private startDate: string;
  private endDate: string;

  // The zone of the hours of a grid; UTC when left out (MET-22)
  private timeZone: string | undefined;

  public constructor(
    id: string,
    startDate: string,
    endDate: string,
    timeZone?: string,
  ) {
    this.id = id;
    this.startDate = startDate;
    this.endDate = endDate;
    this.timeZone = timeZone;
  }

  public getId(): string {
    return this.id;
  }

  public getStartDate(): string {
    return this.startDate;
  }

  public getEndDate(): string {
    return this.endDate;
  }

  public getTimeZone(): string | undefined {
    return this.timeZone;
  }

  public static builder(): MetricsFilterBuilder {
    return new MetricsFilterBuilder();
  }

  public static build(builder: MetricsFilterBuilder): MetricsFilter {
    return new MetricsFilter(
      builder.getId(),
      builder.getStartDate(),
      builder.getEndDate(),
      builder.getTimeZone(),
    );
  }
}

class MetricsFilterBuilder {
  private id!: string;
  private startDate!: string;
  private endDate!: string;
  private timeZone: string | undefined;

  public getId(): string {
    return this.id;
  }

  public setId(id: string): MetricsFilterBuilder {
    this.id = id;
    return this;
  }

  public getStartDate(): string {
    return this.startDate;
  }

  public setStartDate(startDate: string): MetricsFilterBuilder {
    this.startDate = startDate;
    return this;
  }

  public getEndDate(): string {
    return this.endDate;
  }

  public setEndDate(endDate: string): MetricsFilterBuilder {
    this.endDate = endDate;
    return this;
  }

  public getTimeZone(): string | undefined {
    return this.timeZone;
  }

  public setTimeZone(timeZone: string | undefined): MetricsFilterBuilder {
    this.timeZone = timeZone;
    return this;
  }

  public build(): MetricsFilter {
    return new MetricsFilter(
      this.id,
      this.startDate,
      this.endDate,
      this.timeZone,
    );
  }
}
