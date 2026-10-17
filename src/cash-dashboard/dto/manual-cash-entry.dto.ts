import {
    IsIn,
    IsNotEmpty,
    IsNumber,
    IsOptional,
    IsString,
    Min,
} from 'class-validator';

export class CreateManualCashEntryDto {
    @IsIn(['IN', 'OUT'])
    type!: 'IN' | 'OUT';

    @IsNumber()
    @Min(0.01)
    amount!: number;

    @IsString()
    @IsNotEmpty()
    category!: string;

    @IsString()
    @IsNotEmpty()
    description!: string;   // required this time — makes the entry meaningful
}