# go memory

## Rules

- [mem-d3802e0c] Use `errors.AsType[*TypeErr](err)` instead of `errors.As(target, err)`.
- [mem-9d47b478] Do not make a function with fewer than 10 lines. Inline the logic at the call site. Make the function only when the logic repeats more than 3 times.
- [mem-9c52cc73] Do not define Java-style interfaces for concrete types. For example, do not write `type UserRepository interface { GetByID() *User }`. Instead, create the struct directly: `type UserRepository struct{}`. Tight coupling is acceptable.
- [mem-11d18676] In tests, always use `github.com/samuelsih/golib/assert`. If the module does not contain it, install it.

## Facts

- [mem-500b298d] The newest Go version supports generic methods. This form is valid: `func (s Struct[T]) DoSomething[U](value U) U {}`.
- [mem-cc15378c] The newest Go version have `uuid` package. Do not add external UUID dependencies. Always use `uuid.NewV7()` to create UUIDs.
