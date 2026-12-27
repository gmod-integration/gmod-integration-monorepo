import { BaseClass } from '@gmod/shared/BaseClass.js'
import { sanitizeCustomValues, type CustomValue } from '../../utils/customValues.js'

export interface CustomValuesInterface {
  [key: string]: CustomValue
}

/** A player's custom values, bounded on construction so storage and messages only ever see clean scalars. */
export class CustomValues extends BaseClass implements CustomValuesInterface {
  [key: string]: any

  constructor(obj: unknown) {
    super()
    Object.assign(this, sanitizeCustomValues(obj))
  }

  isValid(): boolean {
    return true
  }
}
