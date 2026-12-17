import { IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateMessageConfigDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  academyName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  supportPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  upiId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  upiPayLink?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  bankDetailsText?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  dueDateNoteText?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  gentleReminderTemplate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  urgentReminderTemplate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  detailedStatusTemplate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  paymentPaidTemplate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  paymentPartialTemplate?: string;
}
