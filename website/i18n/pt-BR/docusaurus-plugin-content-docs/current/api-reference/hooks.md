---
title: Hooks
---

Referência dos três hooks React exportados por `@salve-software/react-native-salve-db`. Para a
explicação narrativa — por que eles existem, como a re-renderização ao vivo funciona, e como o
sync interage com eles — veja [Hooks](../guides/hooks.md). Esta página é focada em assinaturas.

```ts
import { useQuery, useInfiniteQuery, useDatabaseReady } from '@salve-software/react-native-salve-db';
```

## `useQuery`

```ts
function useQuery<TSchema extends AnySchema>(
  props: IUseQueryProps<TSchema>
): IUseQueryResult<InferSelectModel<TSchema>>;

interface IUseQueryProps<TSchema> {
  schema: TSchema;
  queryFn: (q: SelectQueryBuilder<TSchema>) => SelectQueryBuilder<TSchema>;
  deps?: readonly JsonValue[];
}

interface IUseQueryResult<TRow> {
  data: TRow[] | null;
  error: unknown;
  isLoading: boolean;
}
```

Executa um `select` contra `schema`, com cache e mantido ao vivo: ele re-executa e re-renderiza
automaticamente sempre que uma escrita toca a tabela de `schema`, não importa a origem (este hook,
outra tela, SQL bruto, ou sync em background nativo). Requer [`useDatabaseReady`](#usedatabaseready)
internamente — `data` permanece `null` e `isLoading` permanece `true` até que o banco de dados
tenha terminado `configure`/`register`. Se `schema.sync?.enabled` for `true`, a montagem também
solicita um sync de leitura para aquele schema.

O resultado é guardado em cache pela query compilada (o SQL e os parâmetros) mais `deps`, então
dois componentes só compartilham um resultado quando executam a mesma query. Um valor que seu
closure `queryFn` usa em `where`/`limit`/`offset` (por exemplo, um valor de filtro) faz parte da
query e não precisa ser listado. `deps` é opcional e comparado com uma stringificação estrutural
estável; use-o para uma entrada que deva re-executar a query sem mudar o SQL nem os parâmetros.

```ts
const { data, isLoading, error } = useQuery({
  schema: UserSchema,
  queryFn: (q) => q.where(eq('active', true)).orderBy('createdAt', 'desc'),
});
```

## `useInfiniteQuery`

```ts
function useInfiniteQuery<TSchema extends AnySchema>(
  props: IUseInfiniteQueryProps<TSchema>
): IUseInfiniteQueryResult<Row<TSchema>>;

interface IUseInfiniteQueryProps<TSchema> {
  schema: TSchema;
  /** Aplique where()/orderBy() aqui — não chame limit()/offset(), o hook gerencia a paginação. */
  queryFn: (q: SelectQueryBuilder<TSchema>) => SelectQueryBuilder<TSchema>;
  /** Linhas buscadas por página, repassadas para .limit() (sujeito a MAX_SYNC_PAGE_SIZE). */
  pageSize: number;
  deps?: readonly JsonValue[];
}

interface IUseInfiniteQueryResult<TRow> {
  /** Todas as linhas carregadas, na ordem da query. */
  data: TRow[] | null;
  error: unknown;
  /** True até que a primeira página tenha carregado. */
  isLoading: boolean;
  hasNextPage: boolean;
  /** No-op se hasNextPage for false. */
  fetchNextPage: () => void;
}
```

Variante paginada de `useQuery`: carrega `pageSize` linhas por vez via `fetchNextPage()`,
acumulando-as em `data`. `pageSize` deve ser um inteiro positivo, senão o hook lança um erro.
Mantido ao vivo da mesma forma que `useQuery` — uma escrita na tabela de `schema` (de qualquer
origem) lê de novo as linhas carregadas, no mesmo lugar: as páginas já carregadas continuam
carregadas, e uma linha que não mudou mantém seu objeto. A paginação recomeça da primeira página
quando a própria query (ou `deps`) muda.

Com um `orderBy`, a próxima página é lida a partir da última linha carregada (paginação por
keyset, empates ordenados pela chave primária), então páginas profundas continuam tão rápidas
quanto a primeira; sem ele, as páginas são lidas com `OFFSET`.

```ts
const { data, hasNextPage, fetchNextPage, isLoading } = useInfiniteQuery({
  schema: UserSchema,
  queryFn: (q) => q.orderBy('createdAt', 'desc'),
  pageSize: 20,
});
```

## `useDatabaseReady`

```ts
function useDatabaseReady(): IDatabaseReadyState;

interface IDatabaseReadyState {
  isReady: boolean;
  isLoading: boolean;
  error: unknown;
}
```

Lê o estado de prontidão do banco de dados definido pelo `SalveDbProvider` ancestral mais próximo.
Usado para bloquear telas/queries até que `configure`/`register` tenham terminado, e para expor
uma falha no momento da inicialização sem quebrar o app. `useQuery` e `useInfiniteQuery` já chamam
isso internamente — use-o diretamente apenas para bloqueio a nível de tela, fora desses hooks.

```ts
const { isReady, isLoading, error } = useDatabaseReady();
if (!isReady) return <SplashScreen loading={isLoading} error={error} />;
```
