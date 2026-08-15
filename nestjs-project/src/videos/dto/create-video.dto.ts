import {
  IsInt,
  IsNotEmpty,
  IsString,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class CreateVideoDto {
  @IsString()
  @Length(1, 255)
  title: string;

  @IsString()
  @IsNotEmpty()
  filename: string;

  @IsInt()
  @Min(1)
  @Max(10737418240)
  fileSizeBytes: number;

  @IsString()
  @Matches(/^video\//)
  mimeType: string;
}
