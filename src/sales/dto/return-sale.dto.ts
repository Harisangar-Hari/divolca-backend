//src/sales/dto/return-sale.dto.ts

import {
    ArrayMinSize,
    IsArray,
    IsInt,
    IsOptional,
    IsString,
    IsUUID,
    Min,
    ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";


export class ReturnSaleItemDto {


    @IsUUID()
    productId!: string;


    @IsInt()
    @Min(1)
    quantity!: number;


    @IsOptional()
    @IsString()
    reason?: string;


}



export class CreateSaleReturnDto {


    @IsString()
    invoiceNumber!: string;


    @IsString()
    reason!: string;


    @IsArray()
    @ArrayMinSize(1)
    @ValidateNested({ each: true })
    @Type(() => ReturnSaleItemDto)
    items!: ReturnSaleItemDto[];


}
