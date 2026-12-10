---
title: Hooks
---

Três hooks cobrem a superfície reativa em primeiro plano: `useQuery` para um
único conjunto de resultados ao vivo, `useInfiniteQuery` para leituras
paginadas, e `useDatabaseReady` para condicionar a renderização ao estado de
boot do `SalveDbProvider`. Todos os três são baseados em cache e re-executam
automaticamente a qualquer escrita na tabela envolvida — independentemente de
a escrita ter vindo deste hook, de outra tela, de SQL bruto, de uma migração,
ou do motor de sincronização nativo.

## `useQuery`

```ts
function useQuery<TSchema extends AnySchema>(props: {
  schema: TSchema;
  queryFn: (q: SelectQueryBuilder<TSchema>) => SelectQueryBuilder<TSchema>;
  deps?: readonly JsonValue[];
}): {
  data: InferSelectModel<TSchema>[] | null;
  isLoading: boolean;
  error: unknown;
};
```

- `schema` — o schema a partir do qual ler e ao qual se inscrever. Qualquer
  `INSERT`/`UPDATE`/`DELETE` contra essa tabela re-executa `queryFn` e
  re-renderiza.
- `queryFn` — recebe um query builder de `select` já vinculado a `schema`;
  aplique `where`/`orderBy`/`limit`/`offset` aqui. Veja o guia
  [Query Builder](../guides/query-builder.md).
- `deps` — opcional. O cache acompanha a própria query: `queryFn` é compilada
  a cada render (sem ser executada) e o resultado é guardado pelo SQL e pelos
  parâmetros dela, então um valor usado em `where`/`limit`/`offset`, por
  exemplo um termo de busca, passa para a nova query sozinho. Passe `deps`
  (serializáveis em JSON) apenas para uma entrada que deva re-executar a query
  sem mudar o SQL nem os parâmetros.

Uma escrita na tabela re-executa a query, mas o componente só re-renderiza
quando o resultado mudou: uma escrita que não toca nas linhas que a query
retorna deixa `data` como o mesmo array. Quando o resultado muda, as linhas
que continuaram iguais mantêm seus objetos (elas são casadas pela chave
primária), então um item de lista envolvido em `React.memo` só re-renderiza
para a própria linha.

As atualizações passam por um throttle: a primeira escrita atualiza a query
na hora, e as escritas que chegam dentro dos próximos `liveQueryThrottleMs`
(um frame por padrão, veja
[`Database.configure`](../api-reference/database.md#databaseconfigureprops-iconfigureprops-void))
viram uma única atualização.

`data` é `null` até que o primeiro resultado chegue; `isLoading` é `true`
enquanto o `SalveDbProvider` ainda está inicializando (`useDatabaseReady`) ou
enquanto esta query específica ainda não produziu um resultado; `error`
expõe tanto um erro de boot do provider quanto um erro de execução da query.

Se `schema.sync.enabled` for `true`, montar o hook também dispara uma
**sincronização com throttle, acionada por leitura**: ler uma tabela
sincronizada aciona `Database.sync(schema.name)` em segundo plano, em vez de
exigir que você mesmo o chame. Veja [Sync](./sync.md) para o contrato
subjacente de push/pull.

```tsx
import { useQuery } from '@salve-software/react-native-salve-db';
import { eq } from '@salve-software/react-native-salve-db';
import { UserSchema } from './schemas/UserSchema';

function UserList({ search }: { search: string }) {
  const { data, isLoading, error } = useQuery({
    schema: UserSchema,
    queryFn: (q) => q.where(eq('name', search)).orderBy('updatedAt', 'desc').limit(50),
  });

  if (isLoading) return <LoadingSpinner />;
  if (error) return <ErrorBanner error={error} />;

  return (
    <FlatList
      data={data ?? []}
      keyExtractor={(user) => String(user.id)}
      renderItem={({ item }) => <UserRow user={item} />}
    />
  );
}
```

Como `data` reflete toda escrita em `users` vinda de qualquer origem, editar
uma linha a partir do [Studio](../studio.md), aplicar um pull de
sincronização, ou escrever a partir de outra tela — tudo re-renderiza essa
lista sem qualquer invalidação manual.

## `useInfiniteQuery`

```ts
function useInfiniteQuery<TSchema extends AnySchema>(props: {
  schema: TSchema;
  queryFn: (q: SelectQueryBuilder<TSchema>) => SelectQueryBuilder<TSchema>;
  pageSize: number;
  deps?: readonly JsonValue[];
}): {
  data: Row<TSchema>[] | null;
  isLoading: boolean;
  error: unknown;
  hasNextPage: boolean;
  fetchNextPage: () => void;
};
```

Mesma semântica de tabela ao vivo do `useQuery`, mais paginação:

- `queryFn` define apenas `where`/`orderBy` — não chame `.limit()`/`.offset()`
  você mesmo, o hook gerencia a paginação e repassa `pageSize` internamente.
- `fetchNextPage()` carrega a próxima página e a acrescenta a `data` (é um
  no-op quando `hasNextPage` já é `false`).
- `data` é o conjunto de todas as linhas carregadas, na ordem da query.

**Uma escrita na tabela de `schema` mantém as páginas que você carregou.** O
hook lê de novo as linhas carregadas, no mesmo lugar: um pull de sincronização
em segundo plano chegando no meio do scroll, ou outra tela alterando uma
linha, atualiza a lista sem colapsá-la de volta para a primeira página. Como
no `useQuery`, uma escrita que não muda nenhuma das linhas carregadas não
re-renderiza, e uma linha que não mudou mantém seu objeto, então um item de
lista memoizado só re-renderiza para a própria linha. Uma linha inserida antes
das carregadas entra na janela, que mantém seu tamanho.

**Dê um `orderBy` à query.** A próxima página passa a ser lida a partir da
última linha carregada (paginação por keyset), então a página 50 custa o mesmo
que a página 2 e uma linha inserida no meio tempo não a desloca; linhas que
empatam na coluna ordenada são ordenadas pela chave primária. Sem `orderBy` o
hook recorre ao `OFFSET`, que fica mais lento quanto mais fundo a lista vai.

`deps` é opcional, como no `useQuery`: a paginação já recomeça quando a
própria query muda, por exemplo um valor de filtro usado no `where`.

```tsx
import { useInfiniteQuery } from '@salve-software/react-native-salve-db';
import { TaskSchema } from './schemas/TaskSchema';

function TaskFeed() {
  const { data, isLoading, hasNextPage, fetchNextPage } = useInfiniteQuery({
    schema: TaskSchema,
    queryFn: (q) => q.orderBy('createdAt', 'desc'),
    pageSize: 20,
  });

  return (
    <FlatList
      data={data ?? []}
      keyExtractor={(task) => String(task.id)}
      renderItem={({ item }) => <TaskRow task={item} />}
      onEndReached={() => hasNextPage && fetchNextPage()}
      refreshing={isLoading}
    />
  );
}
```

## `useDatabaseReady`

```ts
function useDatabaseReady(): {
  isReady: boolean;
  isLoading: boolean;
  error: unknown;
};
```

Lê o estado de prontidão definido pelo `SalveDbProvider` ancestral mais
próximo. O `SalveDbProvider` executa `Database.configure(config)` e depois
`Database.register(schema)` para cada schema em `schemas` na montagem, e
define:

- `{ isReady: false, isLoading: true, error: null }` enquanto configure/register
  estão em execução,
- `{ isReady: true, isLoading: false, error: null }` assim que todo schema
  tiver sido registrado com sucesso,
- `{ isReady: false, isLoading: false, error }` se configure ou qualquer
  chamada de register lançar uma exceção.

`useQuery` e `useInfiniteQuery` já chamam isso internamente e incorporam seu
estado em seus próprios `isLoading`/`error` — você só precisa de
`useDatabaseReady` diretamente ao condicionar algo fora de uma query, como o
próprio shell do app.

```tsx
import { useDatabaseReady } from '@salve-software/react-native-salve-db';

function AppShell({ children }: { children: React.ReactNode }) {
  const { isReady, isLoading, error } = useDatabaseReady();

  if (error) return <BootErrorScreen error={error} />;
  if (isLoading || !isReady) return <SplashScreen />;

  return <>{children}</>;
}
```
