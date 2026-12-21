import clsx from 'clsx'
import styles from './CloudSyncViews.module.css'

export const SyncSwitch = ({
  checked,
  disabled = false,
  ariaLabel,
  onChange,
}: {
  checked: boolean
  disabled?: boolean
  ariaLabel: string
  onChange: (checked: boolean) => void
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={ariaLabel}
    disabled={disabled}
    className={clsx(styles.switch, checked && styles.switchChecked)}
    onClick={() => {
      if (!disabled) {
        onChange(!checked)
      }
    }}
  >
    <span className={styles.switchThumb} />
  </button>
)
